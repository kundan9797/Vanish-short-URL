'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

process.env.LOG_REQUESTS = 'off';
const { load } = require('../src/config');
const { createApp } = require('../src/app');

async function boot(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vanish-'));
  const cfg = load({ dataFile: path.join(dir, 'db.json'), baseUrl: 'http://short.test', baseHost: 'short.test', ...overrides });
  const app = createApp(cfg);
  const server = http.createServer(app.handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { app, cfg, base, dir, close: () => { app.close(); server.close(); } };
}
const post = (base, body, headers = {}) => fetch(`${base}/api/links`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const BROWSER = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36', Referer: 'https://news.example.org/post' };

test('create → redirect → stats → delete lifecycle', async () => {
  const s = await boot();
  try {
    const res = await post(s.base, { url: 'https://example.com/a?b=1' });
    assert.equal(res.status, 201);
    const link = await res.json();
    assert.match(link.code, /^[0-9a-zA-Z]{7}$/);
    assert.equal(link.shortUrl, `http://short.test/${link.code}`);
    assert.ok(link.manageKey.length > 20);

    const r = await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), 'https://example.com/a?b=1');

    const noKey = await fetch(`${s.base}/api/links/${link.code}`);
    assert.equal(noKey.status, 403);
    const stats = await (await fetch(`${s.base}/api/links/${link.code}`, { headers: { 'X-Manage-Key': link.manageKey } })).json();
    assert.equal(stats.clicks, 1);
    assert.deepEqual(stats.browsers, [{ name: 'Chrome', count: 1 }]);
    assert.deepEqual(stats.referrers, [{ name: 'news.example.org', count: 1 }]);
    assert.equal(stats.history.at(-1).clicks, 1);

    const bad = await fetch(`${s.base}/api/links/${link.code}`, { method: 'DELETE', headers: { 'X-Manage-Key': 'nope' } });
    assert.equal(bad.status, 403);
    const del = await fetch(`${s.base}/api/links/${link.code}`, { method: 'DELETE', headers: { 'X-Manage-Key': link.manageKey } });
    assert.equal(del.status, 200);
    const gone = await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER });
    assert.equal(gone.status, 404);
  } finally { s.close(); }
});

test('click limit burns the link; bots and HEAD are not counted', async () => {
  const s = await boot();
  try {
    const link = await (await post(s.base, { url: 'https://example.com', maxClicks: 2 })).json();
    const bot = await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: { 'User-Agent': 'Slackbot-LinkExpanding 1.0' } });
    assert.equal(bot.status, 302);
    const head = await fetch(`${s.base}/${link.code}`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 302);
    assert.equal((await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER })).status, 302);
    assert.equal((await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER })).status, 302);
    assert.equal((await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER })).status, 410);
    const peek = await (await fetch(`${s.base}/api/peek/${link.code}`)).json();
    assert.equal(peek.status, 'exhausted');
    assert.equal(peek.clicksLeft, 0);
  } finally { s.close(); }
});

test('expiry returns 410', async () => {
  const s = await boot();
  try {
    const link = await (await post(s.base, { url: 'https://example.com', expiresIn: 3600 })).json();
    s.app.store.get(link.code).expiresAt = Date.now() - 1;
    const r = await fetch(`${s.base}/${link.code}`, { redirect: 'manual', headers: BROWSER });
    assert.equal(r.status, 410);
    assert.match(await r.text(), /vanished/i);
  } finally { s.close(); }
});

test('custom aliases: valid, taken, reserved, malformed', async () => {
  const s = await boot();
  try {
    assert.equal((await post(s.base, { url: 'https://example.com', alias: 'launch-day' })).status, 201);
    assert.equal((await post(s.base, { url: 'https://example.org', alias: 'launch-day' })).status, 409);
    assert.equal((await post(s.base, { url: 'https://example.org', alias: 'api' })).status, 400);
    assert.equal((await post(s.base, { url: 'https://example.org', alias: 'Terms' })).status, 400);
    assert.equal((await post(s.base, { url: 'https://example.org', alias: 'a b' })).status, 400);
    assert.equal((await post(s.base, { url: 'https://example.org', alias: 'ab' })).status, 400);
  } finally { s.close(); }
});

test('URL validation rejects unsafe or invalid targets', async () => {
  const s = await boot();
  try {
    for (const url of ['javascript:alert(1)', 'ftp://x.com/f', 'not a url', '', 'https://user:pw@example.com', 'http://short.test/abc', 'https://e.com/' + 'a'.repeat(2100)]) {
      assert.equal((await post(s.base, { url })).status, 400, url.slice(0, 40));
    }
    assert.equal((await post(s.base, { url: 'https://example.com', expiresIn: 5 })).status, 400);
    assert.equal((await post(s.base, { url: 'https://example.com', maxClicks: 0 })).status, 400);
    assert.equal((await post(s.base, { url: 'https://example.com', maxClicks: 1.5 })).status, 400);
    const badType = await fetch(`${s.base}/api/links`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(badType.status, 415);
    const badJson = await fetch(`${s.base}/api/links`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
    assert.equal(badJson.status, 400);
    const huge = await fetch(`${s.base}/api/links`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://e.com', pad: 'x'.repeat(9000) }) }).catch(() => ({ status: 413 }));
    assert.equal(huge.status, 413);
  } finally { s.close(); }
});

test('rate limiting returns 429 with Retry-After', async () => {
  const s = await boot({ rateCreatePerMin: 3 });
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await post(s.base, { url: 'https://example.com' })).status, 201);
    const r = await post(s.base, { url: 'https://example.com' });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  } finally { s.close(); }
});

test('pages, security headers, static files and traversal', async () => {
  const s = await boot();
  try {
    const home = await fetch(s.base);
    assert.equal(home.status, 200);
    const body = await home.text();
    assert.match(body, /http:\/\/short\.test\//);
    assert.ok(!body.includes('{{'), 'all template tokens replaced');
    assert.match(home.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    for (const p of ['/terms', '/privacy', '/abuse', '/health', '/robots.txt', '/sitemap.xml', '/css/style.css', '/js/app.js', '/favicon.svg', '/assets/og.png']) {
      assert.equal((await fetch(s.base + p)).status, 200, p);
    }
    assert.equal((await fetch(`${s.base}/nopeNope`)).status, 404);
    assert.equal((await fetch(`${s.base}/..%2f..%2fetc%2fpasswd`)).status, 404);
    assert.equal((await fetch(`${s.base}/css/..%2f..%2fserver.js`)).status, 404);
    assert.equal((await fetch(`${s.base}/partials/header.html`)).status, 404);
    const sm = await (await fetch(`${s.base}/sitemap.xml`)).text();
    assert.match(sm, /http:\/\/short\.test\/terms/);
    const m = await (await fetch(`${s.base}/api/metrics`)).json();
    assert.equal(m.totalCreated, 0);
  } finally { s.close(); }
});

test('peek flags suspicious destinations', async () => {
  const s = await boot();
  try {
    const link = await (await post(s.base, { url: 'http://192.168.0.1/login' })).json();
    const p = await (await fetch(`${s.base}/api/peek/${link.code}`)).json();
    assert.equal(p.host, '192.168.0.1');
    assert.equal(p.warnings.length, 1);
    assert.equal((await fetch(`${s.base}/${link.code}/peek`)).status, 200);
  } finally { s.close(); }
});

test('data persists across restarts and codes never repeat', async () => {
  const s = await boot();
  const link = await (await post(s.base, { url: 'https://example.com/persist' })).json();
  s.close();
  const cfg = load({ dataFile: path.join(s.dir, 'db.json'), baseUrl: 'http://short.test', baseHost: 'short.test' });
  const app2 = createApp(cfg);
  assert.equal(app2.store.get(link.code).url, 'https://example.com/persist');
  const next = app2.store.nextId();
  assert.equal(next, 100001 + 0); // id 100000 was used by the first link
  app2.close();
});

test('vercel entrypoint restores __vpath and accepts pre-parsed req.body', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vanish-vercel-'));
  const prevDataFile = process.env.DATA_FILE;
  process.env.DATA_FILE = path.join(dir, 'db.json');
  try {
    const apiHandler = require('../api/index');
    const server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          apiHandler(req, res);
        });
        return;
      }
      apiHandler(req, res);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const home = await fetch(`${base}/api/index?__vpath=/`);
      assert.equal(home.status, 200);
      assert.match(await home.text(), /<title>Vanish/);

      const created = await fetch(`${base}/api/index?__vpath=/api/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/vercel' }),
      });
      assert.equal(created.status, 201);
      const data = await created.json();
      assert.match(data.code, /^[0-9a-zA-Z]{7}$/);
    } finally {
      server.close();
    }
  } finally {
    if (prevDataFile === undefined) delete process.env.DATA_FILE;
    else process.env.DATA_FILE = prevDataFile;
  }
});
