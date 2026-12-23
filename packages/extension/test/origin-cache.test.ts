import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_CACHE_TTL_MS,
  MAX_CACHE_TTL_MS,
  OriginCacheManager,
  type OriginCacheMap,
} from '../src/core/origin-cache.js';

test('OriginCacheManager isolates data strictly per verified origin', () => {
  const mgr = new OriginCacheManager();
  let map: OriginCacheMap = {};
  const now = 1_000_000;

  map = mgr.set(map, 'https://app-a.example.com', 'session', { id: 'sess-A' }, undefined, now).map;
  map = mgr.set(map, 'https://app-b.example.com', 'session', { id: 'sess-B' }, undefined, now).map;

  const readA = mgr.get(map, 'https://app-a.example.com', 'session', now + 10);
  const readB = mgr.get(map, 'https://app-b.example.com', 'session', now + 10);
  assert.equal(readA.found, true);
  assert.deepEqual(readA.value, { id: 'sess-A' });
  assert.equal(readB.found, true);
  assert.deepEqual(readB.value, { id: 'sess-B' });

  // Deleting or clearing origin A never affects origin B
  map = mgr.clearOrigin(map, 'https://app-a.example.com').map;
  assert.equal(mgr.get(map, 'https://app-a.example.com', 'session', now + 20).found, false);
  assert.equal(mgr.get(map, 'https://app-b.example.com', 'session', now + 20).found, true);

  // Path-based origin normalized to same bucket; disallowed schemes & key injection rejected
  assert.throws(() => mgr.set(map, 'http://insecure.example.com', 'k', 'v'), /Origin not allowed/);
  assert.throws(() => mgr.set(map, 'https://app-a.example.com', 'https://app-b.example.com:session', 'v'), /Invalid cache key/);
  assert.throws(() => mgr.set(map, 'https://app-a.example.com', '../secret', 'v'), /Invalid cache key/);
});

test('OriginCacheManager enforces default TTL, max TTL clamping, lazy expiry, and active sweep', () => {
  const mgr = new OriginCacheManager();
  let map: OriginCacheMap = {};
  const t0 = 10_000;

  const resDefault = mgr.set(map, 'https://app.example.com', 'k1', 'v1', undefined, t0);
  assert.equal(resDefault.entry.expiresAt, t0 + DEFAULT_CACHE_TTL_MS);

  const resClamped = mgr.set(resDefault.map, 'https://app.example.com', 'k2', 'v2', MAX_CACHE_TTL_MS * 5, t0);
  assert.equal(resClamped.entry.expiresAt, t0 + MAX_CACHE_TTL_MS);

  const resShort = mgr.set(resClamped.map, 'https://app.example.com', 'short', 'temp', 5_000, t0);
  map = resShort.map;

  // Lazy expiration on read
  const expiredRead = mgr.get(map, 'https://app.example.com', 'short', t0 + 5_000);
  assert.equal(expiredRead.found, false);
  assert.equal(expiredRead.mutated, true);
  map = expiredRead.map;

  // Active sweep removes remaining expired items
  const swept = mgr.sweepExpired(map, t0 + DEFAULT_CACHE_TTL_MS);
  assert.equal(swept.removedCount, 1);
  assert.equal(mgr.get(swept.map, 'https://app.example.com', 'k1', t0 + DEFAULT_CACHE_TTL_MS).found, false);
  assert.equal(mgr.get(swept.map, 'https://app.example.com', 'k2', t0 + DEFAULT_CACHE_TTL_MS).found, true);

  assert.throws(() => mgr.set(map, 'https://app.example.com', 'bad-ttl', 'x', -1, t0), /positive finite/);
  assert.throws(() => mgr.set(map, 'https://app.example.com', 'zero-ttl', 'x', 0, t0), /positive finite/);
});

test('OriginCacheManager enforces key/byte quotas with LRU eviction and exposes accurate stats', () => {
  const mgr = new OriginCacheManager({
    maxKeysPerOrigin: 2,
    maxBytesPerOrigin: 200,
    maxTotalBytes: 260,
  });
  let map: OriginCacheMap = {};

  map = mgr.set(map, 'https://a.example.com', 'k1', 'alpha', 60_000, 100).map;
  map = mgr.set(map, 'https://a.example.com', 'k2', 'bravo', 60_000, 200).map;
  // Touch k1 so k2 becomes least-recently-used
  map = mgr.get(map, 'https://a.example.com', 'k1', 300).map;
  const third = mgr.set(map, 'https://a.example.com', 'k3', 'charlie', 60_000, 400);
  map = third.map;
  assert.equal(third.evictedCount, 1);
  assert.equal(mgr.get(map, 'https://a.example.com', 'k1', 410).found, true);
  assert.equal(mgr.get(map, 'https://a.example.com', 'k2', 410).found, false);
  assert.equal(mgr.get(map, 'https://a.example.com', 'k3', 410).found, true);

  const stats = mgr.statsForOrigin(map, 'https://a.example.com', 410);
  assert.equal(stats.entryCount, 2);
  assert.ok(stats.totalBytes > 0);
  assert.equal(stats.nextExpiresAt, 60_100);

  // Oversized single entry is rejected without corrupting existing data
  assert.throws(() => mgr.set(map, 'https://a.example.com', 'huge', 'x'.repeat(250), 60_000, 500), /per-origin limit/);
  assert.equal(mgr.statsForOrigin(map, 'https://a.example.com', 500).entryCount, 2);
});

test('OriginCacheManager stores secret envelopes without plaintext and prevents downgrade', () => {
  const mgr = new OriginCacheManager();
  let map: OriginCacheMap = {};
  const now = 5_000;
  const envelope = {
    v: 1 as const,
    alg: 'AES-256-GCM' as const,
    ivBase64: 'AAAAAAAAAAAAAAAA',
    ciphertextBase64: 'BBBBBBBBBBBBBBBBBBBBBB==',
  };

  map = mgr.set(map, 'https://a.example.com', 'token', undefined, 60_000, now, {
    secret: true,
    envelope,
  }).map;

  const raw = JSON.stringify(map);
  assert.equal(raw.includes('"value"'), false, 'secret entry must not persist a plaintext value field');

  const hit = mgr.get(map, 'https://a.example.com', 'token', now + 10);
  assert.equal(hit.found, true);
  assert.equal(hit.secret, true);
  assert.deepEqual(hit.envelope, envelope);

  const stats = mgr.statsForOrigin(map, 'https://a.example.com', now + 10);
  assert.equal(stats.entryCount, 1);
  assert.equal(stats.secretCount, 1);

  // Overwriting a secret key with plaintext must fail until deleted
  assert.throws(
    () => mgr.set(map, 'https://a.example.com', 'token', 'plaintext', 60_000, now + 20),
    /Cannot overwrite secret cache entry/,
  );

  // Deleting allows re-writing cleanly
  map = mgr.delete(map, 'https://a.example.com', 'token').map;
  map = mgr.set(map, 'https://a.example.com', 'token', 'now-plain', 60_000, now + 30).map;
  assert.equal(mgr.statsForOrigin(map, 'https://a.example.com', now + 40).secretCount, 0);
});
