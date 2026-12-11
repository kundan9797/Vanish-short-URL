'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { generateCode, LRUCache, SlidingWindowRateLimiter } = require('./dsa');
const { Store } = require('./store');
const { PostgresStore } = require('./pg-store');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

const PAGES = { '/': 'index.html', '/terms': 'terms.html', '/privacy': 'privacy.html', '/abuse': 'abuse.html' };

const RESERVED = new Set([
  'api', 'health', 'robots.txt', 'sitemap.xml', 'css', 'js', 'assets', 'static', 'public', 'terms', 'privacy',
  'abuse', 'about', 'admin', 'login', 'logout', 'signup', 'register', 'dashboard', 'status', 'peek', 'stats',
  'index', 'favicon', 'www', 'help', 'support', 'contact', 'docs', 'blog', 'pricing', 'null', 'undefined',
]);

const ALIAS_RE = /^[A-Za-z0-9_-]{3,32}$/;
const EXPIRY_CHOICES = new Set([3600, 86_400, 604_800, 2_592_000]); // 1h, 24h, 7d, 30d (seconds)
const MAX_URL_LENGTH = 2048;
const MAX_BODY = 4096;

// ── helpers ──────────────────────────────────────────────────────────────
function parseUserAgent(ua = '') {
  if (/bot|crawl|spider|preview|slurp|facebookexternalhit|whatsapp|telegram|discord|slack|curl|wget|headless/i.test(ua)) {
    return { bot: true };
  }
  let browser = 'Other';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/Firefox\/|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS/.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  let device = 'Desktop';
  if (/iPad|Tablet/i.test(ua)) device = 'Tablet';
  else if (/Mobi|Android|iPhone/i.test(ua)) device = 'Mobile';
  return { bot: false, browser, device };
}

function referrerHost(header, ownHost) {
  if (!header) return 'Direct';
  try {
    const host = new URL(header).host.replace(/^www\./, '');
    return host === ownHost ? 'Direct' : host.slice(0, 80);
  } catch { return 'Direct'; }
}

function validateTarget(raw, cfg) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'Enter a URL to shorten.' };
  const input = raw.trim();
  if (input.length > MAX_URL_LENGTH) return { error: `URL is too long (max ${MAX_URL_LENGTH} characters).` };
  let u;
  try { u = new URL(input); } catch { return { error: 'That doesn’t look like a valid URL. Include http:// or https://.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Only http:// and https:// links are supported.' };
  if (u.username || u.password) return { error: 'URLs containing a username or password are not allowed.' };
  if (u.host === cfg.baseHost) return { error: `That link already points to ${cfg.baseHost}.` };
  return { url: u.href };
}

// ── app factory ──────────────────────────────────────────────────────────
function createApp(cfg, { store } = {}) {
  if (!store) {
    store = cfg.databaseUrl
      ? new PostgresStore({ connectionString: cfg.databaseUrl })
      : new Store({ file: cfg.dataFile });
  }
  const cache = new LRUCache(cfg.cacheSize);
  const limiters = {
    create: new SlidingWindowRateLimiter({ max: cfg.rateCreatePerMin, windowMs: 60_000 }),
    api: new SlidingWindowRateLimiter({ max: cfg.rateReadPerMin, windowMs: 60_000 }),
    redirect: new SlidingWindowRateLimiter({ max: cfg.rateReadPerMin * 5, windowMs: 60_000 }),
  };
  const startedAt = Date.now();
  const pageCache = new Map();

  const csp = [
    "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
    "connect-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", "object-src 'none'",
  ].join('; ');

  function securityHeaders(res) {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (cfg.isHttps) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  function clientIp(req) {
    if (cfg.trustProxy > 0) {
      const chain = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
      const ip = chain[chain.length - cfg.trustProxy];
      if (ip) return ip;
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  function json(res, status, body, headers = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(data);
  }

  function render(file) {
    if (!pageCache.has(file)) {
      const viewsDir = cfg.viewsDir || cfg.publicDir;
      const partial = (n) => fs.readFileSync(path.join(viewsDir, 'partials', `${n}.html`), 'utf8');
      const raw = fs.readFileSync(path.join(viewsDir, file), 'utf8')
        .replace('{{HEADER}}', partial('header')).replace('{{FOOTER}}', partial('footer'));
      pageCache.set(file, raw
        .replaceAll('{{BRAND}}', cfg.brand)
        .replaceAll('{{BASE_URL}}', cfg.baseUrl)
        .replaceAll('{{DOMAIN}}', cfg.baseHost)
        .replaceAll('{{CONTACT_EMAIL}}', cfg.contactEmail)
        .replaceAll('{{YEAR}}', String(new Date().getFullYear())));
    }
    return pageCache.get(file);
  }

  function html(req, res, file, status = 200) {
    const body = render(file);
    res.writeHead(status, {
      'Content-Type': MIME['.html'], 'Content-Length': Buffer.byteLength(body),
      'Cache-Control': status === 200 ? 'public, max-age=300' : 'no-store',
      ...(status !== 200 ? { 'X-Robots-Tag': 'noindex' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function serveStatic(req, res, pathname) {
    const rel = pathname.replace(/^\/+/, '');
    const abs = path.resolve(cfg.publicDir, rel);
    if (!abs.startsWith(cfg.publicDir + path.sep) || path.basename(abs).startsWith('.')) return false;
    const ext = path.extname(abs);
    if (!MIME[ext] || ext === '.html') return false;
    let data;
    try { data = fs.readFileSync(abs); } catch { return false; }
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Content-Length': data.length, 'Cache-Control': 'public, max-age=86400' });
    res.end(req.method === 'HEAD' ? undefined : data);
    return true;
  }

  function readBody(req) {
    let preParsed;
    try { preParsed = req.body; }
    catch { return Promise.reject(Object.assign(new Error('Body must be valid JSON'), { status: 400 })); }
    if (preParsed !== undefined) {
      if (typeof preParsed === 'string') {
        if (Buffer.byteLength(preParsed) > MAX_BODY) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        try { return Promise.resolve(JSON.parse(preParsed || '{}')); }
        catch { return Promise.reject(Object.assign(new Error('Body must be valid JSON'), { status: 400 })); }
      }
      if (Buffer.isBuffer(preParsed)) {
        if (preParsed.length > MAX_BODY) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        try { return Promise.resolve(JSON.parse(preParsed.toString('utf8') || '{}')); }
        catch { return Promise.reject(Object.assign(new Error('Body must be valid JSON'), { status: 400 })); }
      }
      if (preParsed && typeof preParsed === 'object') {
        if (Buffer.byteLength(JSON.stringify(preParsed)) > MAX_BODY) return Promise.reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        return Promise.resolve(preParsed);
      }
    }
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { reject(Object.assign(new Error('Body must be valid JSON'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  function limit(limiter, req, res) {
    const r = limiter.check(clientIp(req));
    res.setHeader('RateLimit-Limit', r.limit);
    res.setHeader('RateLimit-Remaining', r.remaining);
    if (!r.allowed) {
      const retry = Math.max(1, Math.ceil(r.retryAfterMs / 1000));
      json(res, 429, { error: `Too many requests. Try again in ${retry}s.`, retryAfter: retry }, { 'Retry-After': retry });
      return false;
    }
    return true;
  }

  const publicView = (rec) => ({
    code: rec.code,
    shortUrl: `${cfg.baseUrl}/${rec.code}`,
    url: rec.url,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    maxClicks: rec.maxClicks,
    clicks: rec.clicks,
    clicksLeft: rec.maxClicks ? Math.max(0, rec.maxClicks - rec.clicks) : null,
    status: store.status(rec),
  });

  // ── routes ──
  async function createLink(req, res) {
    if (!limit(limiters.create, req, res)) return;
    if (!String(req.headers['content-type'] || '').includes('application/json')) {
      return json(res, 415, { error: 'Content-Type must be application/json.' });
    }
    const body = await readBody(req);

    const target = validateTarget(body.url, cfg);
    if (target.error) return json(res, 400, { error: target.error });

    let expiresAt = null;
    if (body.expiresIn != null && body.expiresIn !== '') {
      const secs = Number(body.expiresIn);
      if (!EXPIRY_CHOICES.has(secs)) return json(res, 400, { error: 'Invalid expiry. Choose 1h, 24h, 7d, 30d or never.' });
      expiresAt = Date.now() + secs * 1000;
    }

    let maxClicks = null;
    if (body.maxClicks != null && body.maxClicks !== '') {
      const n = Number(body.maxClicks);
      if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return json(res, 400, { error: 'Click limit must be a whole number from 1 to 1,000,000.' });
      maxClicks = n;
    }

    let code;
    if (body.alias != null && body.alias !== '') {
      const alias = String(body.alias);
      if (!ALIAS_RE.test(alias)) return json(res, 400, { error: 'Alias must be 3–32 characters: letters, numbers, “-” or “_”.' });
      if (RESERVED.has(alias.toLowerCase())) return json(res, 400, { error: 'That alias is reserved. Try another.' });
      if (await store.has(alias)) return json(res, 409, { error: 'That alias is already taken.' });
      code = alias;
    } else {
      do { code = generateCode(await store.nextId()); } while ((await store.has(code)) || RESERVED.has(code.toLowerCase()));
    }

    let created;
    try {
      created = await store.create({ code, url: target.url, expiresAt, maxClicks });
    } catch (err) {
      if (err && err.code === '23505') return json(res, 409, { error: 'That alias is already taken.' });
      throw err;
    }
    const { rec, manageKey } = created;
    cache.put(code, { url: rec.url });
    return json(res, 201, { ...publicView(rec), manageKey });
  }

  function authorised(req, res, rec) {
    if (!store.verifyKey(rec, req.headers['x-manage-key'])) {
      json(res, 403, { error: 'Invalid or missing management key.' });
      return false;
    }
    return true;
  }

  async function linkStats(req, res, code) {
    const rec = await store.get(code, { withStats: true });
    if (!rec) return json(res, 404, { error: 'Link not found.' });
    if (!authorised(req, res, rec)) return;
    const top = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count }));
    return json(res, 200, {
      ...publicView(rec),
      browsers: top(rec.browsers), devices: top(rec.devices), referrers: top(rec.referrers),
      history: await store.history(rec, 14),
    });
  }

  async function deleteLink(req, res, code) {
    const rec = await store.get(code);
    if (!rec) return json(res, 404, { error: 'Link not found.' });
    if (!authorised(req, res, rec)) return;
    await store.delete(code);
    cache.delete(code);
    return json(res, 200, { deleted: true });
  }

  async function peek(req, res, code) {
    const rec = await store.get(code);
    if (!rec) return json(res, 404, { error: 'Link not found.' });
    const view = publicView(rec);
    let host = '';
    try { host = new URL(rec.url).hostname; } catch { /* stored URLs are pre-validated */ }
    const warnings = [];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) warnings.push('The destination is a raw IP address.');
    if (host.split('.').some((p) => p.startsWith('xn--'))) warnings.push('The destination domain uses international characters that can imitate another site.');
    if (/^https?:\/\/[^/]*@/.test(rec.url)) warnings.push('The destination contains a username.');
    return json(res, 200, { code: view.code, shortUrl: view.shortUrl, url: view.url, host, createdAt: view.createdAt,
      expiresAt: view.expiresAt, clicksLeft: view.clicksLeft, status: view.status, warnings });
  }

  async function metrics(req, res) {
    const c = await store.counts();
    return json(res, 200, { ...c, cache: cache.stats(), rateLimiter: { trackedClients: limiters.create.trackedClients },
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) }, { 'Cache-Control': 'public, max-age=5' });
  }

  async function redirect(req, res, code) {
    if (!limit(limiters.redirect, req, res)) return;
    const head = req.method === 'HEAD';
    let entry = cache.get(code);
    if (!entry) {
      const rec = await store.get(code);
      if (!rec) return html(req, res, '404.html', 404);
      entry = { url: rec.url };
      cache.put(code, entry);
    }
    const ua = head ? { bot: true } : parseUserAgent(req.headers['user-agent']);
    if (ua.bot) {
      // HEAD requests and link-preview bots are redirected but never counted, so stats stay honest
      // and a "burn after N clicks" link can't be used up by a chat app unfurling it.
      const rec = await store.get(code);
      if (!rec || store.status(rec) !== 'active') {
        cache.delete(code);
        return html(req, res, rec ? 'gone.html' : '404.html', rec ? 410 : 404);
      }
    } else {
      const result = await store.registerClick(code, {
        browser: ua.browser, device: ua.device, referrer: referrerHost(req.headers.referer, cfg.baseHost),
      });
      if (!result.ok) {
        cache.delete(code);
        return html(req, res, result.reason === 'missing' ? '404.html' : 'gone.html', result.reason === 'missing' ? 404 : 410);
      }
      if (result.exhausted) cache.delete(code);
    }
    res.writeHead(302, { Location: entry.url, 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    res.end();
  }

  async function route(req, res, pathname) {
    const method = req.method;
    if (pathname === '/health') return json(res, 200, { status: 'ok', uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) });

    if (pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': MIME['.txt'], 'Cache-Control': 'public, max-age=86400' });
      return res.end(`User-agent: *\nAllow: /$\nAllow: /terms\nAllow: /privacy\nDisallow: /api/\nDisallow: /*/peek\n\nSitemap: ${cfg.baseUrl}/sitemap.xml\n`);
    }
    if (pathname === '/sitemap.xml') {
      const urls = ['/', '/terms', '/privacy', '/abuse'].map((p) => `  <url><loc>${cfg.baseUrl}${p === '/' ? '' : p}</loc></url>`).join('\n');
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
    }

    // API
    if (pathname.startsWith('/api/')) {
      const parts = pathname.slice(5).split('/').filter(Boolean);
      if (parts[0] === 'links' && parts.length === 1 && method === 'POST') return createLink(req, res);
      if (!['GET', 'DELETE', 'HEAD'].includes(method)) return json(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, POST, DELETE' });
      if (!limit(limiters.api, req, res)) return;
      if (parts[0] === 'metrics' && parts.length === 1) return metrics(req, res);
      if (parts[0] === 'links' && parts.length === 2) {
        if (method === 'DELETE') return deleteLink(req, res, parts[1]);
        return linkStats(req, res, parts[1]);
      }
      if (parts[0] === 'peek' && parts.length === 2) return peek(req, res, parts[1]);
      return json(res, 404, { error: 'Unknown endpoint.' });
    }

    if (method !== 'GET' && method !== 'HEAD') return json(res, 405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });

    if (PAGES[pathname]) return html(req, res, PAGES[pathname]);
    if (serveStatic(req, res, pathname)) return;

    const peekMatch = pathname.match(/^\/([A-Za-z0-9_-]{3,32})\/peek$/);
    if (peekMatch) return html(req, res, 'peek.html');

    const codeMatch = pathname.match(/^\/([A-Za-z0-9_-]{3,32})$/);
    if (codeMatch && !RESERVED.has(codeMatch[1].toLowerCase())) return redirect(req, res, codeMatch[1]);

    return html(req, res, '404.html', 404);
  }

  async function handler(req, res) {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      if (process.env.LOG_REQUESTS === 'off') return;
      // Privacy: no IP addresses or user agents are logged.
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      console.log(JSON.stringify({ t: new Date().toISOString(), method: req.method, path: req.url.split('?')[0], status: res.statusCode, ms: Math.round(ms * 10) / 10 }));
    });
    securityHeaders(res);
    try {
      let pathname;
      try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
      catch { return json(res, 400, { error: 'Bad request.' }); }
      await route(req, res, pathname);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(JSON.stringify({ level: 'error', msg: err.message, stack: err.stack }));
      if (!res.headersSent) json(res, status, { error: status === 500 ? 'Internal server error.' : err.message });
      else res.end();
    }
  }

  // Housekeeping: bounded memory for limiters, purge long-expired links.
  const timer = process.env.VERCEL ? null : setInterval(() => {
    Object.values(limiters).forEach((l) => l.sweep());
    Promise.resolve(store.sweep()).then((codes) => codes.forEach((c) => cache.delete(c))).catch(() => {});
  }, 60_000);
  timer?.unref();

  return { handler, store, cache, limiters, close: () => { if (timer) clearInterval(timer); store.flush(); } };
}

module.exports = { createApp, parseUserAgent, validateTarget, RESERVED };
