'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeBase62, decodeBase62, generateCode, scrambleId, LRUCache, SlidingWindowRateLimiter, CODE_LENGTH } = require('../src/dsa');

test('base62 round-trips and pads', () => {
  for (const n of [0, 1, 61, 62, 3843, 100000, 2 ** 40]) assert.equal(decodeBase62(encodeBase62(n)), BigInt(n));
  assert.equal(encodeBase62(0), '0');
  assert.equal(encodeBase62(61), 'Z');
  assert.equal(encodeBase62(1, 7), '0000001');
  assert.throws(() => decodeBase62('a-b'));
});

test('generated codes are fixed length, unique and non-sequential', () => {
  const seen = new Set();
  let sequentialPairs = 0;
  let prev = null;
  for (let id = 100000; id < 300000; id += 1) {
    const code = generateCode(id);
    assert.equal(code.length, CODE_LENGTH);
    assert.ok(!seen.has(code), `collision at ${id}`);
    seen.add(code);
    const s = scrambleId(id);
    if (prev !== null && s - prev === 1n) sequentialPairs += 1;
    prev = s;
  }
  assert.equal(sequentialPairs, 0);
});

test('LRU evicts least recently used and supports delete', () => {
  const c = new LRUCache(2);
  c.put('a', 1); c.put('b', 2);
  assert.equal(c.get('a'), 1);          // a is now MRU
  c.put('c', 3);                        // evicts b
  assert.equal(c.get('b'), undefined);
  assert.deepEqual(c.keys(), ['c', 'a']);
  assert.equal(c.delete('a'), true);
  assert.equal(c.delete('a'), false);
  c.put('c', 99);
  assert.equal(c.get('c'), 99);
  const s = c.stats();
  assert.equal(s.evictions, 1);
  assert.ok(s.hits >= 2 && s.misses === 1);
});

test('sliding window limiter allows max then blocks, then recovers', () => {
  let t = 1000;
  const rl = new SlidingWindowRateLimiter({ max: 3, windowMs: 1000, now: () => t });
  assert.equal(rl.check('ip').remaining, 2);
  t += 100; assert.ok(rl.check('ip').allowed);
  t += 100; assert.equal(rl.check('ip').remaining, 0);
  t += 100;
  const blocked = rl.check('ip');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 700);
  assert.ok(rl.check('other').allowed);   // independent clients
  t += 701;                               // first request leaves the window
  assert.ok(rl.check('ip').allowed);
  t += 5000; rl.sweep();
  assert.equal(rl.trackedClients, 0);
});

test('limiter handles heavy churn without unbounded growth', () => {
  let t = 0;
  const rl = new SlidingWindowRateLimiter({ max: 1e9, windowMs: 100, now: () => t });
  for (let i = 0; i < 20000; i += 1) { t += 10; rl.check('x'); }
  const b = rl.clients.get('x');
  assert.ok(b.ts.length < 200, `bucket should be compacted, got ${b.ts.length}`);
});
