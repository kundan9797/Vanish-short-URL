'use strict';
/**
 * Core data structures. Dependency-free, clock-injectable, unit-tested.
 *
 *  1. Base62 + bijective ID scrambling  — compact, non-guessable short codes, zero collisions
 *  2. LRU cache (hash map + doubly linked list) — O(1) get / put / delete
 *  3. Sliding-window rate limiter — amortised O(1) per request, bounded memory
 */

// ───────────────────────── 1. Base62 ─────────────────────────
const CHARSET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const BASE = 62n;
const CODE_LENGTH = 7;
const CODE_SPACE = BASE ** BigInt(CODE_LENGTH); // 3,521,614,606,208 codes

function encodeBase62(num, minLength = 0) {
  let n = BigInt(num);
  if (n < 0n) throw new RangeError('encodeBase62 expects a non-negative integer');
  let out = '';
  do {
    out = CHARSET[Number(n % BASE)] + out;
    n /= BASE;
  } while (n > 0n);
  return out.padStart(minLength, CHARSET[0]);
}

function decodeBase62(str) {
  let n = 0n;
  for (const ch of str) {
    const i = CHARSET.indexOf(ch);
    if (i < 0) throw new RangeError(`Invalid Base62 character: ${ch}`);
    n = n * BASE + BigInt(i);
  }
  return n;
}

// Sequential IDs would make every link enumerable (/aaaaab, /aaaaac …). Multiplying by a
// constant coprime with 62 and adding an offset (mod 62^7) is a bijection on the code
// space: codes look random, can never collide, and the counter stays a simple integer.
const MULTIPLIER = 2654435761n; // odd and not divisible by 31 → coprime with 62
const OFFSET = 1234567890123n;

function scrambleId(id) {
  const n = BigInt(id);
  if (n < 0n || n >= CODE_SPACE) throw new RangeError('ID outside code space');
  return (n * MULTIPLIER + OFFSET) % CODE_SPACE;
}

function generateCode(id) {
  return encodeBase62(scrambleId(id), CODE_LENGTH);
}

// ───────────────────────── 2. LRU cache ─────────────────────────
class LRUNode {
  constructor(key, value) {
    this.key = key;
    this.value = value;
    this.prev = null;
    this.next = null;
  }
}

class LRUCache {
  constructor(capacity = 1000) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be >= 1');
    this.capacity = capacity;
    this.map = new Map();
    this.head = new LRUNode(null, null); // sentinel: most recently used side
    this.tail = new LRUNode(null, null); // sentinel: least recently used side
    this.head.next = this.tail;
    this.tail.prev = this.head;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  _unlink(node) {
    node.prev.next = node.next;
    node.next.prev = node.prev;
  }

  _pushFront(node) {
    node.next = this.head.next;
    node.prev = this.head;
    this.head.next.prev = node;
    this.head.next = node;
  }

  get(key) {
    const node = this.map.get(key);
    if (!node) {
      this.misses += 1;
      return undefined;
    }
    this.hits += 1;
    this._unlink(node);
    this._pushFront(node);
    return node.value;
  }

  put(key, value) {
    const existing = this.map.get(key);
    if (existing) {
      existing.value = value;
      this._unlink(existing);
      this._pushFront(existing);
      return;
    }
    const node = new LRUNode(key, value);
    this.map.set(key, node);
    this._pushFront(node);
    if (this.map.size > this.capacity) {
      const lru = this.tail.prev;
      this._unlink(lru);
      this.map.delete(lru.key);
      this.evictions += 1;
    }
  }

  delete(key) {
    const node = this.map.get(key);
    if (!node) return false;
    this._unlink(node);
    return this.map.delete(key);
  }

  has(key) {
    return this.map.has(key);
  }

  get size() {
    return this.map.size;
  }

  /** Keys from most- to least-recently used. */
  keys() {
    const out = [];
    for (let n = this.head.next; n !== this.tail; n = n.next) out.push(n.key);
    return out;
  }

  stats() {
    const lookups = this.hits + this.misses;
    return {
      size: this.size,
      capacity: this.capacity,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRatio: lookups ? this.hits / lookups : 0,
    };
  }
}

// ───────────────────────── 3. Sliding-window limiter ─────────────────────────
class SlidingWindowRateLimiter {
  /**
   * @param {{max:number, windowMs:number, now?:()=>number}} opts
   */
  constructor({ max = 60, windowMs = 60_000, now = Date.now } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
    this.clients = new Map(); // key -> { ts: number[], head: number }
  }

  _bucket(key, now) {
    let b = this.clients.get(key);
    if (!b) {
      b = { ts: [], head: 0 };
      this.clients.set(key, b);
    }
    // Advance a head pointer instead of Array#shift (which is O(n)).
    const cutoff = now - this.windowMs;
    while (b.head < b.ts.length && b.ts[b.head] <= cutoff) b.head += 1;
    if (b.head > 64 && b.head * 2 > b.ts.length) {
      b.ts = b.ts.slice(b.head);
      b.head = 0;
    }
    return b;
  }

  /** Records a hit if allowed. */
  check(key) {
    const now = this.now();
    const b = this._bucket(key, now);
    const used = b.ts.length - b.head;
    if (used >= this.max) {
      const retryAfterMs = Math.max(0, b.ts[b.head] + this.windowMs - now);
      return { allowed: false, limit: this.max, remaining: 0, retryAfterMs };
    }
    b.ts.push(now);
    return { allowed: true, limit: this.max, remaining: this.max - used - 1, retryAfterMs: 0 };
  }

  /** Drop idle clients so memory stays bounded. Call periodically. */
  sweep() {
    const now = this.now();
    for (const [key, b] of this.clients) {
      const last = b.ts[b.ts.length - 1];
      if (last === undefined || last <= now - this.windowMs) this.clients.delete(key);
    }
  }

  get trackedClients() {
    return this.clients.size;
  }
}

module.exports = {
  CHARSET,
  CODE_LENGTH,
  CODE_SPACE,
  encodeBase62,
  decodeBase62,
  scrambleId,
  generateCode,
  LRUCache,
  SlidingWindowRateLimiter,
};
