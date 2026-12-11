'use strict';
const crypto = require('node:crypto');
const { neon } = require('@neondatabase/serverless');

const DAY = 86_400_000;
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/**
 * PostgreSQL-backed link store (Neon serverless driver, matches db/schema.sql).
 * Privacy by design: no IPs, no cookies, no user agents are stored — only aggregate counters.
 */
class PostgresStore {
  constructor({ connectionString, now = Date.now } = {}) {
    if (!connectionString) throw new Error('PostgresStore requires a connectionString');
    this.sql = neon(connectionString);
    this.now = now;
    this._initPromise = null;
  }

  _ensureSchema() {
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await this.sql`
          CREATE TABLE IF NOT EXISTS links (
            code        VARCHAR(32) PRIMARY KEY,
            url         TEXT        NOT NULL CHECK (char_length(url) <= 2048),
            key_hash    CHAR(64)    NOT NULL,
            max_clicks  INTEGER     CHECK (max_clicks BETWEEN 1 AND 1000000),
            clicks      INTEGER     NOT NULL DEFAULT 0,
            expires_at  TIMESTAMPTZ,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `;
        await this.sql`
          CREATE INDEX IF NOT EXISTS idx_links_expires ON links (expires_at) WHERE expires_at IS NOT NULL
        `;
        await this.sql`
          CREATE TABLE IF NOT EXISTS click_stats (
            code      VARCHAR(32) NOT NULL REFERENCES links(code) ON DELETE CASCADE,
            day       DATE        NOT NULL,
            dimension TEXT        NOT NULL CHECK (dimension IN ('browser','device','referrer')),
            value     TEXT        NOT NULL,
            clicks    INTEGER     NOT NULL DEFAULT 0,
            PRIMARY KEY (code, day, dimension, value)
          )
        `;
        await this.sql`CREATE SEQUENCE IF NOT EXISTS vanish_code_seq START WITH 100000`;
        await this.sql`
          CREATE TABLE IF NOT EXISTS vanish_meta (
            id      SMALLINT PRIMARY KEY DEFAULT 1,
            created BIGINT NOT NULL DEFAULT 0,
            clicks  BIGINT NOT NULL DEFAULT 0
          )
        `;
        await this.sql`
          INSERT INTO vanish_meta (id, created, clicks) VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING
        `;
      })().catch((err) => {
        this._initPromise = null;
        throw err;
      });
    }
    return this._initPromise;
  }

  _rowToRec(row, statsRows = []) {
    const rec = {
      code: row.code,
      url: row.url,
      createdAt: new Date(row.created_at).getTime(),
      expiresAt: row.expires_at ? new Date(row.expires_at).getTime() : null,
      maxClicks: row.max_clicks != null ? Number(row.max_clicks) : null,
      clicks: Number(row.clicks),
      keyHash: row.key_hash,
      browsers: {},
      devices: {},
      referrers: {},
      daily: {},
    };
    for (const r of statsRows) {
      const count = Number(r.clicks);
      if (r.dimension === 'browser') {
        rec.browsers[r.value] = (rec.browsers[r.value] || 0) + count;
        const d = typeof r.day === 'string' ? r.day.slice(0, 10) : new Date(r.day).toISOString().slice(0, 10);
        rec.daily[d] = (rec.daily[d] || 0) + count;
      } else if (r.dimension === 'device') {
        rec.devices[r.value] = (rec.devices[r.value] || 0) + count;
      } else if (r.dimension === 'referrer') {
        rec.referrers[r.value] = (rec.referrers[r.value] || 0) + count;
      }
    }
    return rec;
  }

  flush() {}

  async nextId() {
    await this._ensureSchema();
    const rows = await this.sql`SELECT nextval('vanish_code_seq') AS id`;
    return Number(rows[0].id);
  }

  async has(code) {
    await this._ensureSchema();
    const rows = await this.sql`SELECT 1 FROM links WHERE code = ${code} LIMIT 1`;
    return rows.length > 0;
  }

  async get(code, { withStats = false } = {}) {
    await this._ensureSchema();
    const rows = await this.sql`
      SELECT code, url, key_hash, max_clicks, clicks, expires_at, created_at
      FROM links
      WHERE code = ${code}
      LIMIT 1
    `;
    if (!rows.length) return undefined;
    if (!withStats) return this._rowToRec(rows[0]);
    const stats = await this.sql`
      SELECT day, dimension, value, clicks
      FROM click_stats
      WHERE code = ${code}
    `;
    return this._rowToRec(rows[0], stats);
  }

  async create({ code, url, expiresAt = null, maxClicks = null }) {
    await this._ensureSchema();
    const manageKey = crypto.randomBytes(24).toString('base64url');
    const keyHash = sha256(manageKey);
    const createdIso = new Date(this.now()).toISOString();
    const expiresIso = expiresAt ? new Date(expiresAt).toISOString() : null;
    const [rows] = await this.sql.transaction((txn) => [
      txn`
        INSERT INTO links (code, url, key_hash, max_clicks, clicks, expires_at, created_at)
        VALUES (${code}, ${url}, ${keyHash}, ${maxClicks}, 0, ${expiresIso}, ${createdIso})
        RETURNING code, url, key_hash, max_clicks, clicks, expires_at, created_at
      `,
      txn`UPDATE vanish_meta SET created = created + 1 WHERE id = 1`,
    ]);
    return { rec: this._rowToRec(rows[0]), manageKey };
  }

  verifyKey(rec, key) {
    if (typeof key !== 'string' || !key) return false;
    const a = Buffer.from(sha256(key));
    const b = Buffer.from(rec.keyHash);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  status(rec) {
    if (rec.expiresAt && this.now() >= rec.expiresAt) return 'expired';
    if (rec.maxClicks && rec.clicks >= rec.maxClicks) return 'exhausted';
    return 'active';
  }

  async delete(code) {
    await this._ensureSchema();
    const rows = await this.sql`DELETE FROM links WHERE code = ${code} RETURNING code`;
    return rows.length > 0;
  }

  async registerClick(code, meta) {
    await this._ensureSchema();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const day = dayKey(nowMs);
    const updated = await this.sql`
      UPDATE links
      SET clicks = clicks + 1
      WHERE code = ${code}
        AND (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
        AND (max_clicks IS NULL OR clicks < max_clicks)
      RETURNING code, url, key_hash, max_clicks, clicks, expires_at, created_at
    `;
    if (!updated.length) {
      const rec = await this.get(code);
      if (!rec) return { ok: false, reason: 'missing' };
      return { ok: false, reason: this.status(rec), rec };
    }
    const browser = String(meta.browser || 'Other');
    const device = String(meta.device || 'Desktop');
    const referrer = String(meta.referrer || 'Direct');
    await this.sql.transaction((txn) => [
      txn`UPDATE vanish_meta SET clicks = clicks + 1 WHERE id = 1`,
      txn`
        INSERT INTO click_stats (code, day, dimension, value, clicks)
        VALUES (${code}, ${day}::date, 'browser', ${browser}, 1)
        ON CONFLICT (code, day, dimension, value) DO UPDATE SET clicks = click_stats.clicks + 1
      `,
      txn`
        INSERT INTO click_stats (code, day, dimension, value, clicks)
        VALUES (${code}, ${day}::date, 'device', ${device}, 1)
        ON CONFLICT (code, day, dimension, value) DO UPDATE SET clicks = click_stats.clicks + 1
      `,
      txn`
        INSERT INTO click_stats (code, day, dimension, value, clicks)
        VALUES (${code}, ${day}::date, 'referrer', ${referrer}, 1)
        ON CONFLICT (code, day, dimension, value) DO UPDATE SET clicks = click_stats.clicks + 1
      `,
    ]);
    const rec = this._rowToRec(updated[0]);
    return { ok: true, rec, exhausted: this.status(rec) === 'exhausted' };
  }

  async sweep(graceMs = DAY) {
    await this._ensureSchema();
    const cutoff = new Date(this.now() - graceMs).toISOString();
    const rows = await this.sql`
      DELETE FROM links
      WHERE expires_at IS NOT NULL AND expires_at <= ${cutoff}::timestamptz
      RETURNING code
    `;
    return rows.map((r) => r.code);
  }

  async counts() {
    await this._ensureSchema();
    const nowIso = new Date(this.now()).toISOString();
    const [metaRows, activeRows] = await this.sql.transaction((txn) => [
      txn`SELECT created, clicks FROM vanish_meta WHERE id = 1`,
      txn`
        SELECT COUNT(*)::int AS active
        FROM links
        WHERE (expires_at IS NULL OR expires_at > ${nowIso}::timestamptz)
          AND (max_clicks IS NULL OR clicks < max_clicks)
      `,
    ]);
    return {
      totalCreated: Number(metaRows[0]?.created || 0),
      active: Number(activeRows[0]?.active || 0),
      totalClicks: Number(metaRows[0]?.clicks || 0),
    };
  }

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

module.exports = { PostgresStore };
