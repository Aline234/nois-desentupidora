'use strict';
const { enabled, isId, record, logFailure } = require('./_metrics');

const PUBLIC_ORIGINS = [
  'https://www.noisdesentupidora.com.br',
  'https://noisdesentupidora.com.br',
  'https://nois-desentupidora.vercel.app'
];
const PREVIEW_ORIGIN = 'https://nois-desentupidora-teste-aline-9883.vercel.app';

function pageOrigin(headers) {
  const origin = headers.origin;
  if (typeof origin !== 'string') return false;
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || url.host !== headers.host) return false;
  if (process.env.VERCEL_ENV === 'production') return PUBLIC_ORIGINS.includes(origin);
  if (process.env.VERCEL_ENV === 'preview') {
    return [PREVIEW_ORIGIN, ...[process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL]
      .filter(Boolean).map(host => 'https://' + host)].includes(origin);
  }
  return ['localhost', '127.0.0.1'].includes(url.hostname) && url.protocol === 'http:';
}

module.exports = async function pageviews(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  if (!enabled()) return res.status(204).end();

  const headers = req.headers;
  if (!pageOrigin(headers) || headers['sec-fetch-site'] !== 'same-origin'
      || headers['sec-fetch-mode'] !== 'same-origin' || headers['sec-fetch-dest'] !== 'empty') {
    return res.status(403).end();
  }
  const purpose = [headers['sec-purpose'], headers.purpose, headers['x-purpose']].join(' ');
  const agent = headers['user-agent'];
  if (/prefetch|prerender|preview/i.test(purpose) || typeof agent !== 'string'
      || !agent || /bot\b|crawler|spider|headless|preview|curl\b|wget\b|python-requests/i.test(agent)) {
    return res.status(204).end();
  }
  if (!/^application\/json(?:\s*;|$)/i.test(headers['content-type'] || '')
      || !req.body || Array.isArray(req.body) || !isId(req.body.id)
      || Object.keys(req.body).length !== 1) {
    return res.status(400).end();
  }
  try {
    const status = await record('pageviews', req.body.id);
    if (status === -1) {
      res.setHeader('Retry-After', '60');
      return res.status(429).end();
    }
    return res.status(204).end();
  } catch (error) {
    logFailure('pageviews', error);
    return res.status(503).end();
  }
};
