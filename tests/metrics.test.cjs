'use strict';

const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { request } = require('node:http');
const { beforeEach, afterEach, test } = require('node:test');
const { createHttpFunction } = require('./helpers/http-function.cjs');
const { setupMetrics } = require('./helpers/metrics-redis.cjs');
const { record, recordGeneralPageview, readMetrics } = require('../api/_metrics.js');

const host = 'www.noisdesentupidora.com.br';
const origin = 'https://' + host;
let http;
let redis;
let serial = 0;

beforeEach(async () => {
  redis = setupMetrics();
  http = await createHttpFunction();
  http.directContact('production', host);
  process.env.ALLOWED_ORIGIN = origin;
});
afterEach(async () => {
  await http.close();
  redis.close();
});

function view(id, headers = {}, body = { id }) {
  return new Promise((resolve, reject) => {
    const req = request(http.base + '/api/pageviews', {
      method: 'POST',
      headers: {
        host, origin, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'same-origin',
        'sec-fetch-dest': 'empty', 'user-agent': 'Mozilla/5.0 Chrome/145.0.0.0',
        'content-type': 'application/json', ...headers
      }
    }, response => {
      response.resume();
      resolve({ status: response.statusCode, headers: response.headers });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function verify(interactionId, body = {}) {
  return http.fetch(http.base + '/api/verify-turnstile', {
    method: 'POST',
    headers: {
      origin, 'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.' + (++serial)
    },
    body: JSON.stringify({ mode: 'direct', token: 'local-turnstile-test-only', interactionId, ...body })
  });
}

function admin(token, path = '/api/metricas', headers = {}) {
  return http.fetch(http.base + path, {
    headers: { accept: 'application/json', ...(token && { authorization: 'Bearer ' + token }), ...headers }
  });
}

test('HTTP de visualizações deduplica retries e exige origem e contexto de navegação', async () => {
  const id = randomUUID();
  const repeated = await Promise.all([view(id), view(id), view(id.toUpperCase())]);
  assert.deepEqual(repeated.map(response => response.status), [204, 204, 204]);
  const evaluated = redis.calls.length;
  assert.equal((await view(id, { origin: 'https://' + host + '.example.com' })).status, 403);
  assert.equal((await view(id, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await view(id, { 'sec-fetch-mode': 'navigate' })).status, 403);
  assert.equal((await view(id, { 'sec-fetch-dest': 'document' })).status, 403);
  assert.equal((await view(id, { 'sec-fetch-mode': '' })).status, 403);
  assert.equal((await view(randomUUID(), { 'sec-purpose': 'prefetch;prerender' })).status, 204);
  assert.equal((await view(randomUUID(), { 'user-agent': 'ExampleBot' })).status, 204);
  assert.equal((await view('bad-id')).status, 400);
  assert.equal((await view(id, {}, { id, path: '/index.html' })).status, 400);
  assert.equal(redis.calls.length, evaluated);
  const { periods } = await readMetrics();
  assert.deepEqual(periods.total, { pageviews: 1, authorized: 0, failed: 0, generalPageviews: null, estimatedRate: null });
  assert.ok(redis.calls[0][0].endsWith(':' + require('node:crypto').createHash('sha256').update(id).digest('hex')));
  assert.ok(!JSON.stringify(redis.calls).includes(id));
  assert.ok([...redis.expiry.values()].includes(172800));
  assert.ok([...redis.expiry.values()].includes(7776000));
});

test('Preview aceita somente URLs declaradas e separa seus totais de Production', async () => {
  const preview = 'example-branch-aline-9883.vercel.app';
  await view(randomUUID());
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_BRANCH_URL = preview;
  try {
    assert.equal((await view(randomUUID())).status, 403);
    assert.equal((await view(randomUUID(), { host: preview, origin: 'https://' + preview })).status, 204);
    assert.equal((await view(randomUUID(), { host: preview + '.evil.test', origin: 'https://' + preview + '.evil.test' })).status, 403);
    assert.equal((await readMetrics()).periods.total.pageviews, 1);
    assert.ok([...redis.entries.keys()].some(key => key.startsWith('{nois-metrics:preview:v1}')));
    assert.ok([...redis.entries.keys()].some(key => key.startsWith('{nois-metrics:production:v1}')));
  } finally {
    delete process.env.VERCEL_BRANCH_URL;
  }
});

test('Redis compartilhado separa totais, dias, limitação de tráfego e deduplicação por ambiente', async () => {
  const timestamp = new Date('2026-12-10T14:00:05Z');
  const viewId = randomUUID();
  const interactionId = randomUUID();
  const zero = { pageviews: 0, authorized: 0, failed: 0, generalPageviews: null, estimatedRate: null };
  process.env.VERCEL_ENV = 'preview';
  assert.equal(await record('pageviews', viewId, timestamp), 1);
  assert.equal(await record('authorized', interactionId, timestamp), 1);
  assert.equal(await record('failed', randomUUID(), timestamp), 1);
  assert.deepEqual((await readMetrics(timestamp)).periods.today,
    { pageviews: 1, authorized: 1, failed: 1, generalPageviews: null, estimatedRate: null });

  process.env.VERCEL_ENV = 'production';
  const clean = await readMetrics(timestamp);
  assert.deepEqual(clean.periods.total, zero);
  assert.deepEqual(clean.daily[0], { date: '2026-12-10', ...zero });
  for (const [field, id] of [['pageviews', viewId], ['authorized', interactionId]]) {
    assert.equal(await record(field, id, timestamp), 1);
    assert.equal(await record(field, id, timestamp), 0);
  }
  assert.equal((await readMetrics(timestamp)).periods.today.failed, 0);
  const keys = [...redis.entries.keys()];
  for (const category of ['total', 'day:', 'view:', 'interaction:', 'traffic:']) {
    for (const env of ['production', 'preview']) {
      assert.ok(keys.some(key => key.startsWith(`{nois-metrics:${env}:v1}:${category}`)));
    }
  }
  assert.equal(keys.length, 11);
});

test('ambiente Vercel indefinido não seleciona outro namespace', async () => {
  process.env.VERCEL = '1';
  for (const env of [undefined, 'unknown']) {
    if (env === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env;
    await assert.rejects(record('pageviews', randomUUID()), { message: 'invalid_environment' });
    await assert.rejects(readMetrics(), { message: 'invalid_environment' });
  }
  assert.equal(redis.calls.length, 0);
});

test('limite global de visualizações não cobra duplicatas nem limita autorizações', async () => {
  const now = new Date('2026-12-10T14:00:05Z');
  const id = randomUUID();
  assert.equal(await record('pageviews', id, now), 1);
  for (let index = 1; index < 120; index++) {
    assert.equal(await record('pageviews', randomUUID(), now), 1);
  }
  assert.equal(await record('pageviews', id, now), 0);
  assert.equal(await record('pageviews', randomUUID(), now), -1);
  process.env.METRICS_GENERAL_PAGEVIEWS = 'true';
  assert.equal(await recordGeneralPageview(now), 1);
  assert.equal(await record('authorized', randomUUID(), now), 1);
  assert.equal(await record('pageviews', randomUUID(), new Date('2026-12-10T14:01:00Z')), 1);
});

test('falhas do Siteverify são agregadas, sucesso real autoriza uma vez por interação', async () => {
  const id = randomUUID();
  assert.equal((await verify(id, { token: '' })).status, 400);
  assert.equal(redis.calls.length, 0);
  http.state.hostname = host + '.example.com';
  let response = await verify(id);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).whatsappUrl, undefined);
  http.state.hostname = host;
  http.state.action = 'qualification';
  assert.equal((await verify(id)).status, 403);
  http.state.action = 'whatsapp_contact';
  const successful = await Promise.all([verify(id), verify(id)]);
  for (response of successful) {
    assert.equal(response.status, 200);
    assert.match((await response.json()).whatsappUrl, /^https:\/\/wa\.me\//);
  }
  http.state.success = false;
  assert.equal((await verify(id)).status, 403);
  http.state.cloudflareStatus = 503;
  response = await verify(randomUUID());
  assert.equal(response.status, 502);
  assert.equal((await response.json()).whatsappUrl, undefined);
  assert.deepEqual((await readMetrics()).periods.total,
    { pageviews: 0, authorized: 1, failed: 2, generalPageviews: null, estimatedRate: null });
  assert.ok(!/local-turnstile-test-only|203\.0\.113|5511950566792/.test(JSON.stringify(redis.calls)));
});

test('Redis indisponível não interfere no WhatsApp e retorna erro redigido na leitura', async () => {
  redis.fail(true);
  const warnings = [];
  const warn = console.warn;
  console.warn = (...parts) => warnings.push(parts);
  try {
    const response = await verify(randomUUID());
    assert.equal(response.status, 200);
    assert.match((await response.json()).whatsappUrl, /^https:\/\/wa\.me\//);
    assert.equal((await view(randomUUID())).status, 503);
    const unavailable = await admin(redis.token);
    assert.equal(unavailable.status, 503);
    assert.match(unavailable.headers.get('cache-control'), /no-store/);
    assert.ok(!(await unavailable.text()).includes('metrics-test.upstash.io'));
    assert.deepEqual(warnings, [
      ['[metrics]', 'authorized', 'redis_http'],
      ['[metrics]', 'pageviews', 'redis_http'],
      ['[metrics]', 'read', 'redis_http']
    ]);
  } finally {
    console.warn = warn;
  }
});

test('histórico consentido usa o calendário de São Paulo sem preencher a série geral', async () => {
  const time = str => new Date(str);
  for (const [field, timestamp] of [
    ['pageviews', '2026-12-10T02:59:59Z'],
    ['authorized', '2026-12-10T02:59:59Z'],
    ['pageviews', '2026-12-10T03:00:00Z'],
    ['failed', '2026-12-10T03:00:01Z'],
    ['pageviews', '2026-12-10T03:00:02Z'],
    ['pageviews', '2026-12-03T17:00:00Z'],
    ['authorized', '2026-11-11T17:00:00Z'],
    ['pageviews', '2026-11-10T17:00:00Z']
  ]) {
    assert.equal(await record(field, randomUUID(), time(timestamp)), 1);
  }
  const { timezone, today, daily, periods } = await readMetrics(time('2026-12-10T15:00:00Z'));
  assert.equal(timezone, 'America/Sao_Paulo');
  assert.equal(today, '2026-12-10');
  assert.equal(daily.length, 30);
  assert.equal(daily[1].date, '2026-12-09');
  assert.equal(daily[1].estimatedRate, null);
  assert.equal(daily[2].estimatedRate, null);
  assert.equal(daily.at(-1).date, '2026-11-11');
  const generalUnavailable = { generalPageviews: null, estimatedRate: null };
  assert.deepEqual(periods.today, { pageviews: 2, authorized: 0, failed: 1, ...generalUnavailable });
  assert.deepEqual(periods.last7, { pageviews: 3, authorized: 1, failed: 1, ...generalUnavailable });
  assert.deepEqual(periods.last30, { pageviews: 4, authorized: 2, failed: 1, ...generalUnavailable });
  assert.deepEqual(periods.total, { pageviews: 5, authorized: 2, failed: 1, ...generalUnavailable });
});

test('HTTP geral exige ativação e grava somente contadores, inclusive em requisições concorrentes', async () => {
  const id = randomUUID();
  const event = { kind: 'general' };
  assert.equal((await view(id, {}, event)).status, 204);
  assert.equal(redis.calls.length, 0);
  process.env.METRICS_GENERAL_PAGEVIEWS = 'true';
  assert.equal((await view(id, { 'sec-purpose': 'prefetch' }, event)).status, 204);
  assert.equal((await view(id, { 'user-agent': 'ExampleBot' }, event)).status, 204);
  assert.equal((await view(id, { origin: 'https://untrusted.example' }, event)).status, 403);
  assert.equal((await view(id, {}, { ...event, campaign: 'sensitive-query' })).status, 400);
  assert.equal((await view(id, {}, { ...event, id })).status, 400);
  assert.equal(redis.calls.length, 0);
  const repeated = await Promise.all([view(id, {}, event), view(id, {}, event), view(id, {}, event)]);
  assert.deepEqual(repeated.map(response => response.status), [204, 204, 204]);
  const write = redis.calls[0];
  assert.ok(write[0].includes(':day:'));
  assert.ok(write[1].endsWith(':total'));
  assert.ok(write[2].includes(':general-traffic:'));
  assert.equal(redis.expiry.get(write[2]), 120);
  assert.equal(redis.entries.size, 3);
  assert.ok(!JSON.stringify(redis.calls).includes(id));
  let metrics = await readMetrics();
  assert.deepEqual(metrics.general, { enabled: true, since: metrics.today });
  assert.equal(metrics.periods.total.generalPageviews, 3);
  assert.equal(metrics.periods.total.pageviews, 0);
  assert.equal((await view(id)).status, 204);
  metrics = await readMetrics();
  assert.equal(metrics.periods.total.generalPageviews, 3);
  assert.equal(metrics.periods.total.pageviews, 1);
  redis.fail(true);
  assert.equal((await view(id, {}, event)).status, 503);
  assert.equal((await verify(randomUUID())).status, 200);
});

test('requisições gerais concorrentes respeitam o limite e não consomem a cota consentida', async () => {
  const now = new Date('2026-12-12T15:30:00Z');
  process.env.METRICS_GENERAL_PAGEVIEWS = 'true';
  const concurrent = await Promise.all(Array.from({ length: 126 }, () => recordGeneralPageview(now)));
  assert.equal(concurrent.filter(status => status === 1).length, 120);
  assert.equal(concurrent.filter(status => status === -1).length, 6);
  assert.equal((await readMetrics(now)).periods.today.generalPageviews, 120);
  assert.equal(await record('pageviews', randomUUID(), now), 1);
  assert.equal(await recordGeneralPageview(new Date('2026-12-12T15:31:00Z')), 1);
});

test('a taxa usa apenas autorizações registradas durante a coleta geral e não altera a série anterior', async () => {
  const yesterday = new Date('2026-12-10T02:59:59Z');
  const today = new Date('2026-12-10T03:00:00Z');
  const tomorrow = new Date('2026-12-11T03:00:00Z');
  process.env.METRICS_GENERAL_PAGEVIEWS = 'true';
  await record('authorized', randomUUID(), yesterday);
  await record('authorized', randomUUID(), today);
  await record('pageviews', randomUUID(), yesterday);
  await recordGeneralPageview(today);
  for (let index = 0; index < 2; index++) await record('authorized', randomUUID(), today);
  let summary = await readMetrics(tomorrow);
  assert.deepEqual(summary.general, { enabled: true, since: '2026-12-10' });
  assert.equal(summary.daily[2].generalPageviews, null);
  assert.equal(summary.periods.today.estimatedRate, null);
  assert.equal(summary.periods.total.estimatedRate, 2);
  assert.equal(summary.periods.total.authorized, 4);
  assert.equal(summary.periods.total.pageviews, 1);
  assert.equal(summary.periods.last7.estimatedRate, 2);
  assert.equal(summary.periods.last30.estimatedRate, 2);
  process.env.METRICS_GENERAL_PAGEVIEWS = 'false';
  await record('authorized', randomUUID(), tomorrow);
  assert.equal(await recordGeneralPageview(tomorrow), 0);
  summary = await readMetrics(tomorrow);
  assert.equal(summary.general.enabled, false);
  assert.equal(summary.periods.total.authorized, 5);
  assert.equal(summary.periods.total.estimatedRate, 2);
  process.env.VERCEL_ENV = 'preview';
  process.env.METRICS_GENERAL_PAGEVIEWS = 'true';
  assert.equal((await readMetrics(tomorrow)).periods.total.generalPageviews, null);
  assert.equal(await recordGeneralPageview(today), 1);
  assert.equal((await readMetrics(tomorrow)).periods.total.generalPageviews, 1);
});

test('as duas rotas administrativas protegem dados e jamais os armazenam em cache', async () => {
  for (const path of ['/api/metricas', '/admin/metricas']) {
    const unauthorized = await admin(undefined, path);
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('cache-control'), 'private, no-store, max-age=0');
    assert.equal(unauthorized.headers.get('vercel-cdn-cache-control'), 'no-store');
    assert.equal(unauthorized.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.equal((await admin(randomUUID(), path)).status, 401);
    const shell = await admin(undefined, path, { accept: 'text/html' });
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(shell.headers.get('content-type'), /text\/html; charset=utf-8/);
    const html = await shell.text();
    assert.match(html, /Acesso administrativo/);
    assert.ok(!html.includes(redis.token));
    assert.ok(!html.includes('GTM-'));
  }
  assert.equal(redis.calls.length, 0);
  const authorized = await admin(redis.token);
  assert.equal(authorized.status, 200);
  assert.match(authorized.headers.get('content-type'), /application\/json/);
  assert.equal((await authorized.json()).daily.length, 30);
  process.env.METRICS_ENABLED = 'false';
  assert.equal((await admin(redis.token)).status, 503);
  assert.equal((await view(randomUUID())).status, 204);
  assert.equal((await verify(randomUUID())).status, 200);
  assert.equal(redis.calls.length, 1);
});

test('credencial hexadecimal do Preview autentica usando o par REST do Marketplace', async () => {
  const token = randomBytes(32).toString('hex');
  assert.equal(token.length, 64);
  process.env.METRICS_ADMIN_TOKEN = token;
  const marketplace = {
    KV_REST_API_URL: process.env.UPSTASH_REDIS_REST_URL,
    KV_REST_API_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN
  };
  const previous = Object.fromEntries(Object.keys(marketplace).map(name => [name, process.env[name]]));
  Object.assign(process.env, marketplace);
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    assert.equal((await admin(undefined)).status, 401);
    assert.equal((await admin(token.slice(0, 43))).status, 401);
    assert.equal((await admin('g'.repeat(64))).status, 401);
    assert.equal((await admin(randomBytes(32).toString('hex'))).status, 401);
    assert.equal(redis.calls.length, 0);
    const response = await admin(token);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const body = await response.text();
    assert.equal(JSON.parse(body).daily.length, 30);
    assert.ok(!body.includes(token));
    assert.equal(redis.calls.length, 1);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('503 de configuração e de Redis têm a mesma resposta pública e diagnóstico redigido', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...parts) => warnings.push(parts);
  try {
    for (const flag of [undefined, 'false', '"true"', 'TRUE']) {
      if (flag === undefined) delete process.env.METRICS_ENABLED;
      else process.env.METRICS_ENABLED = flag;
      const response = await admin(redis.token);
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: 'Os dados estão temporariamente indisponíveis.' });
    }
    process.env.METRICS_ENABLED = 'true';
    process.env.METRICS_ADMIN_TOKEN = 'invalid-environment-value';
    const invalidConfig = await admin(redis.token);
    assert.equal(invalidConfig.status, 503);
    assert.deepEqual(await invalidConfig.json(), { error: 'Os dados estão temporariamente indisponíveis.' });
    assert.equal(redis.calls.length, 0);
    process.env.METRICS_ADMIN_TOKEN = redis.token;
    redis.fail(true);
    const unavailable = await admin(redis.token);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: 'Os dados estão temporariamente indisponíveis.' });
    assert.deepEqual(warnings, [
      ...Array.from({ length: 4 }, () => ['[metrics]', 'read', 'metrics_disabled']),
      ['[metrics]', 'read', 'admin_token_invalid_configuration'],
      ['[metrics]', 'read', 'redis_http']
    ]);
  } finally {
    console.warn = warn;
  }
});
