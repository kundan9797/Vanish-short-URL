'use strict';
const path = require('node:path');

try { if (typeof process.loadEnvFile === 'function') process.loadEnvFile(); } catch { /* no .env file */ }

const int = (name, fallback) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

function load(overrides = {}) {
  const port = int('PORT', 3000);
  const baseUrl = (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const cfg = {
    env: process.env.NODE_ENV || 'development',
    port,
    host: process.env.HOST || '0.0.0.0',
    baseUrl,
    baseHost: new URL(baseUrl).host,
    brand: process.env.BRAND || 'Vanish',
    contactEmail: process.env.CONTACT_EMAIL || 'abuse@' + new URL(baseUrl).hostname,
    trustProxy: int('TRUST_PROXY', 0),
    dataFile: path.resolve(process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json')),
    publicDir: path.join(__dirname, '..', 'public'),
    cacheSize: int('CACHE_SIZE', 1000),
    rateCreatePerMin: int('RATE_CREATE_PER_MIN', 20),
    rateReadPerMin: int('RATE_READ_PER_MIN', 120),
    ...overrides,
  };
  cfg.isHttps = cfg.baseUrl.startsWith('https://');
  return cfg;
}

module.exports = { load };
