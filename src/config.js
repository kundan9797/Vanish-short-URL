'use strict';
const os = require('node:os');
const path = require('node:path');

try { if (typeof process.loadEnvFile === 'function') process.loadEnvFile(); } catch { /* no .env file */ }

const int = (name, fallback) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

function defaultBaseUrl(port) {
  if (process.env.BASE_URL) return process.env.BASE_URL;
  if (process.env.VERCEL_ENV === 'production' && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${port}`;
}

function load(overrides = {}) {
  const port = int('PORT', 3000);
  const baseUrl = defaultBaseUrl(port).replace(/\/+$/, '');
  const defaultDataFile = process.env.VERCEL
    ? path.join(os.tmpdir(), 'vanish-db.json')
    : path.join(__dirname, '..', 'data', 'db.json');
  const cfg = {
    env: process.env.NODE_ENV || 'development',
    port,
    host: process.env.HOST || '0.0.0.0',
    baseUrl,
    baseHost: new URL(baseUrl).host,
    brand: process.env.BRAND || 'Vanish',
    contactEmail: process.env.CONTACT_EMAIL || 'abuse@' + new URL(baseUrl).hostname,
    trustProxy: int('TRUST_PROXY', process.env.VERCEL ? 1 : 0),
    databaseUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
    dataFile: path.resolve(process.env.DATA_FILE || defaultDataFile),
    publicDir: path.join(__dirname, '..', 'public'),
    viewsDir: path.join(__dirname, '..', 'views'),
    cacheSize: int('CACHE_SIZE', 1000),
    rateCreatePerMin: int('RATE_CREATE_PER_MIN', 20),
    rateReadPerMin: int('RATE_READ_PER_MIN', 120),
    ...overrides,
  };
  cfg.isHttps = cfg.baseUrl.startsWith('https://');
  return cfg;
}

module.exports = { load };
