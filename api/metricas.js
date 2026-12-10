'use strict';
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { enabled, authorized, adminConfigured, readMetrics, logFailure } = require('./_metrics');
const unavailable = { error: 'Os dados estão temporariamente indisponíveis.' };

module.exports = async function metricas(req, res) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  res.setHeader('Vary', 'Accept, Authorization');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Método não permitido.' });
  }
  if (/\btext\/html\b/i.test(req.headers.accept || '')) {
    // A página inicial contém apenas o formulário de acesso. Nenhum dado é incorporado.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).end(readFileSync(join(__dirname, '_metrics-dashboard.html'), 'utf8'));
  }
  const metricsEnabled = enabled();
  if (!metricsEnabled || !adminConfigured()) {
    console.warn('[metrics]', 'read', metricsEnabled ? 'admin_token_invalid_configuration' : 'metrics_disabled');
    return res.status(503).json(unavailable);
  }
  if (!authorized(req.headers.authorization)) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="metricas"');
    return res.status(401).json({ error: 'Credencial de acesso inválida ou ausente.' });
  }
  try {
    return res.status(200).json(await readMetrics());
  } catch (error) {
    logFailure('read', error);
    return res.status(503).json(unavailable);
  }
};
