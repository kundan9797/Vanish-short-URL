'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DAY = 86_400_000;
const HISTORY_DAYS = 30;

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const MAX_BUCKETS = 50; // caps per-link memory even if referrers are attacker-controlled
function bump(obj, key) {
  let k = String(key);
  if (k === '__proto__' || (!Object.hasOwn(obj, k) && Object.keys(obj).length >= MAX_BUCKETS)) k = 'Other';
  obj[k] = (obj[k] || 0) + 1;
}

/**
 * File-backed link store (atomic JSON snapshots, debounced).
 * Interface is deliberately small so it can be swapped for Postgres (see db/schema.sql).
 * Privacy by design: no IPs, no cookies, no user agents are stored — only aggregate counters.
 */
class Store {
  constructor({ file, now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.links = new Map();
    this.meta = { nextId: 100000, created: 0, clicks: 0 };
    this._timer = null;
    this._dirty = false;
    this._load();
  }

  // ── persistence ──
  _load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.meta = { ...this.meta, ...raw.meta };
      for (const rec of raw.links || []) this.links.set(rec.code, rec);
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(JSON.stringify({ level: 'error', msg: 'store load failed', err: err.message }));
    }
  }

  _touch() {
    this._dirty = true;
    if (this._timer || !this.file) return;
    this._timer = setTimeout(() => { this._timer = null; this.flush(); }, 400);
    this._timer.unref?.();
  }

  flush() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    if (!this.file || !this._dirty) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ meta: this.meta, links: [...this.links.values()] }));
    fs.renameSync(tmp, this.file); // atomic on POSIX
    this._dirty = false;
  }

  // ── links ──
  nextId() {
    const id = this.meta.nextId;
    this.meta.nextId += 1;
    this._touch();
    return id;
  }

  has(code) { return this.links.has(code); }
  get(code) { return this.links.get(code); }

  create({ code, url, expiresAt = null, maxClicks = null }) {
    const manageKey = crypto.randomBytes(24).toString('base64url');
    const rec = {
      code, url, createdAt: this.now(), expiresAt, maxClicks,
      clicks: 0, keyHash: sha256(manageKey),
      browsers: {}, devices: {}, referrers: {}, daily: {},
    };
    this.links.set(code, rec);
    this.meta.created += 1;
    this._touch();
    return { rec, manageKey };
  }

  verifyKey(rec, key) {
    if (typeof key !== 'string' || !key) return false;
    const a = Buffer.from(sha256(key));
    const b = Buffer.from(rec.keyHash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  delete(code) {
    const ok = this.links.delete(code);
    if (ok) this._touch();
    return ok;
  }

  status(rec) {
    if (rec.expiresAt && this.now() >= rec.expiresAt) return 'expired';
    if (rec.maxClicks && rec.clicks >= rec.maxClicks) return 'exhausted';
    return 'active';
  }

  /** Atomically validates and counts a visit. Node is single-threaded, so no race. */
  registerClick(code, meta) {
    const rec = this.links.get(code);
    if (!rec) return { ok: false, reason: 'missing' };
    const status = this.status(rec);
    if (status !== 'active') return { ok: false, reason: status, rec };
    rec.clicks += 1;
    this.meta.clicks += 1;
    bump(rec.browsers, meta.browser);
    bump(rec.devices, meta.device);
    bump(rec.referrers, meta.referrer);
    bump(rec.daily, dayKey(this.now()));
    const days = Object.keys(rec.daily).sort();
    while (days.length > HISTORY_DAYS) delete rec.daily[days.shift()];
    this._touch();
    return { ok: true, rec, exhausted: this.status(rec) === 'exhausted' };
  }

  /** Remove links that expired/ran out more than `graceMs` ago. Returns removed codes. */
  sweep(graceMs = DAY) {
    const now = this.now();
    const removed = [];
    for (const [code, rec] of this.links) {
      if (rec.expiresAt && now >= rec.expiresAt + graceMs) removed.push(code);
    }
    removed.forEach((c) => this.links.delete(c));
    if (removed.length) this._touch();
    return removed;
  }

  counts() {
    let active = 0;
    for (const rec of this.links.values()) if (this.status(rec) === 'active') active += 1;
    return { totalCreated: this.meta.created, active, totalClicks: this.meta.clicks };
  }

  /** Last N days as [{date, clicks}] including zero days. */
  history(rec, days = 14) {
    const out = [];
    const now = this.now();
    for (let i = days - 1; i >= 0; i -= 1) {
      const date = dayKey(now - i * DAY);
      out.push({ date, clicks: rec.daily[date] || 0 });
    }
    return out;
  }
}

module.exports = { Store };
