'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const { waitUntil } = require('@vercel/functions');

const TIME_ZONE = 'America/Sao_Paulo';
const DAY = 86400;
const DEDUPE_TTL = 2 * DAY;
const DAILY_TTL = 90 * DAY;
const PAGEVIEWS_PER_MINUTE = 120;
const EVENT_FIELDS = ['pageviews', 'authorized', 'failed'];
const FIELDS = [...EVENT_FIELDS, 'generalPageviews', 'comparableAuthorized'];
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Duas representações dos mesmos 32 bytes aleatórios, com comparação textual exata.
const ADMIN_TOKEN = /^(?:[A-Za-z0-9_-]{43}|[A-Fa-f0-9]{64})$/;
const localDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
});

// Todas as chaves compartilham um hash tag. Nenhuma contém IP, URL ou token Turnstile.
const LIMIT_PAGEVIEWS = `
local function acceptPageview(key, limit)
  if tonumber(redis.call('GET', key) or '0') >= limit then return false end
  if redis.call('INCR', key) == 1 then redis.call('EXPIRE', key, 120) end
  return true
end
`;

const WRITE = LIMIT_PAGEVIEWS + `
local field = ARGV[1]
if redis.call('HEXISTS', KEYS[1], field) == 1 then return 0 end
if field == 'failed' and redis.call('HEXISTS', KEYS[1], 'authorized') == 1 then return 0 end
if field == 'pageviews' and not acceptPageview(KEYS[4], tonumber(ARGV[4])) then return -1 end
redis.call('HSET', KEYS[1], field, 1)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
redis.call('HINCRBY', KEYS[2], field, 1)
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
redis.call('HINCRBY', KEYS[3], field, 1)
if field == 'authorized' and ARGV[6] == '1' then
  local started = redis.call('HGET', KEYS[3], 'generalStartedOn')
  if started and ARGV[5] >= started then
    redis.call('HINCRBY', KEYS[2], 'comparableAuthorized', 1)
    redis.call('HINCRBY', KEYS[3], 'comparableAuthorized', 1)
  end
end
return 1
`;

const WRITE_GENERAL = LIMIT_PAGEVIEWS + `
if not acceptPageview(KEYS[3], tonumber(ARGV[1])) then return -1 end
redis.call('HINCRBY', KEYS[1], 'generalPageviews', 1)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
redis.call('HINCRBY', KEYS[2], 'generalPageviews', 1)
local started = redis.call('HGET', KEYS[2], 'generalStartedOn')
if not started or ARGV[3] < started then
  redis.call('HSET', KEYS[2], 'generalStartedOn', ARGV[3])
end
return 1
`;

const READ = `
local rows = {}
for i, key in ipairs(KEYS) do
  rows[i] = redis.call('HMGET', key, 'pageviews', 'authorized', 'failed', 'generalPageviews', 'comparableAuthorized')
end
return {redis.call('HGET', KEYS[1], 'generalStartedOn') or false, rows}
`;

class MetricsError extends Error {}
const enabled = () => process.env.METRICS_ENABLED === 'true';
const generalPageviewsEnabled = () => enabled() && process.env.METRICS_GENERAL_PAGEVIEWS === 'true';
const isId = value => typeof value === 'string' && ID.test(value);
const digest = value => createHash('sha256').update(value).digest();
const prefix = () => {
  const env = process.env.VERCEL_ENV;
  if (env === 'production' || env === 'preview') return `{nois-metrics:${env}:v1}`;
  // Um deployment hospedado sem ambiente reconhecido não deve gravar no namespace local.
  if (process.env.VERCEL === '1') throw new MetricsError('invalid_environment');
  return '{nois-metrics:development:v1}';
};

function dayInSaoPaulo(now) {
  const parts = Object.fromEntries(localDate.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

async function redis(command) {
  const raw = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!raw || !token) throw new MetricsError('not_configured');
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || !url.hostname.endsWith('.upstash.io')
      || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new MetricsError('invalid_endpoint');
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    redirect: 'error',
    signal: AbortSignal.timeout(1500)
  });
  if (!response.ok) throw new MetricsError('redis_http');
  const payload = await response.json();
  if (!payload || payload.error || !Object.hasOwn(payload, 'result')) throw new MetricsError('redis_response');
  return payload.result;
}

async function record(field, id, now = new Date()) {
  if (!EVENT_FIELDS.includes(field) || !isId(id)) throw new MetricsError('invalid_event');
  const base = prefix();
  const group = field === 'pageviews' ? 'view' : 'interaction';
  const date = dayInSaoPaulo(now);
  const keys = [
    `${base}:${group}:${digest(id.toLowerCase()).toString('hex')}`,
    `${base}:day:${date}`,
    `${base}:total`,
    `${base}:traffic:${Math.floor(now.getTime() / 60000)}`
  ];
  const result = await redis(['EVAL', WRITE, keys.length, ...keys, field,
    DEDUPE_TTL, DAILY_TTL, PAGEVIEWS_PER_MINUTE, date, Number(generalPageviewsEnabled())]);
  if (![1, 0, -1].includes(result)) throw new MetricsError('invalid_write');
  return result;
}

async function recordGeneralPageview(now = new Date()) {
  if (!generalPageviewsEnabled()) return 0;
  const base = prefix();
  const date = dayInSaoPaulo(now);
  const keys = [`${base}:day:${date}`, `${base}:total`, `${base}:general-traffic:${Math.floor(now.getTime() / 60000)}`];
  const result = await redis(['EVAL', WRITE_GENERAL, keys.length, ...keys, PAGEVIEWS_PER_MINUTE, DAILY_TTL, date]);
  if (result !== 1 && result !== -1) throw new MetricsError('invalid_write');
  return result;
}

function logFailure(operation, error) {
  const code = error instanceof MetricsError ? error.message : 'redis_unavailable';
  console.warn('[metrics]', operation, code);
}

async function recordTurnstile(field, id) {
  if (!enabled() || !isId(id)) return;
  const task = record(field, id).catch(error => logFailure(field, error));
  if (process.env.VERCEL === '1') {
    try {
      waitUntil(task);
      return;
    } catch (error) {
      logFailure('background', error);
    }
  }
  // O teste/local aguarda a conclusão. O transporte tem prazo máximo.
  await task;
}

function totals(row) {
  if (!Array.isArray(row) || row.length !== FIELDS.length) throw new MetricsError('invalid_totals');
  const values = row.map(value => {
    if (value === null || value === false) return 0; // campo ausente em Redis/Lua
    const count = Number(value);
    if (!Number.isSafeInteger(count) || count < 0) throw new MetricsError('invalid_totals');
    return count;
  });
  return Object.fromEntries(FIELDS.map((field, index) => [field, values[index]]));
}

function withRate({ comparableAuthorized, generalPageviews, ...counts }, hasGeneralHistory) {
  return {
    ...counts,
    generalPageviews: hasGeneralHistory ? generalPageviews : null,
    estimatedRate: hasGeneralHistory && generalPageviews > 0 ? comparableAuthorized / generalPageviews : null
  };
}

async function readMetrics(now = new Date()) {
  const today = dayInSaoPaulo(now);
  const midnight = Date.parse(today + 'T00:00:00Z');
  const dates = Array.from({ length: 30 }, (_, index) =>
    new Date(midnight - index * DAY * 1000).toISOString().slice(0, 10));
  const base = prefix();
  const keys = [`${base}:total`, ...dates.map(date => `${base}:day:${date}`)];
  const result = await redis(['EVAL', READ, keys.length, ...keys]);
  if (!Array.isArray(result) || result.length !== 2) throw new MetricsError('invalid_rows');
  const [start, rows] = result;
  if (!Array.isArray(rows) || rows.length !== keys.length) throw new MetricsError('invalid_rows');
  const since = start === false || start === null ? null : start;
  if (since !== null && (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(since))) {
    throw new MetricsError('invalid_rows');
  }
  const measured = rows.slice(1).map(totals);
  const daily = dates.map((date, index) => ({ date, ...withRate(measured[index], since !== null && date >= since) }));
  const hasGeneralHistory = since !== null && today >= since;
  const sum = days => withRate(Object.fromEntries(FIELDS.map(field =>
    [field, measured.slice(0, days).reduce((count, day) => count + day[field], 0)])), hasGeneralHistory);
  return {
    timezone: TIME_ZONE, today, generatedAt: now.toISOString(), daily,
    general: { enabled: generalPageviewsEnabled(), since },
    periods: { total: withRate(totals(rows[0]), hasGeneralHistory), today: sum(1), last7: sum(7), last30: sum(30) }
  };
}

function adminConfigured() {
  return ADMIN_TOKEN.test(process.env.METRICS_ADMIN_TOKEN || '');
}

function authorized(header) {
  if (!adminConfigured() || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const token = header.slice(7);
  return ADMIN_TOKEN.test(token) && timingSafeEqual(digest(token), digest(process.env.METRICS_ADMIN_TOKEN));
}

module.exports = { enabled, isId, record, recordGeneralPageview, recordTurnstile, logFailure, readMetrics, adminConfigured, authorized };
