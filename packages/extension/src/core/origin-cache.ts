import { isAllowedWebOrigin, normalizeOrigin } from './consent.js';
import type { EncryptedPayloadV1 } from './secret-envelope.js';

export const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const MAX_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MAX_KEYS_PER_ORIGIN = 50;
export const MAX_BYTES_PER_ORIGIN = 512 * 1024; // 512 KiB
export const MAX_TOTAL_CACHE_BYTES = 4 * 1024 * 1024; // 4 MiB (well below 10 MiB storage.local cap)
export const MAX_KEY_LENGTH = 128;

const VALID_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export interface CacheEntry {
  secret?: boolean;
  value?: unknown;
  envelope?: EncryptedPayloadV1;
  createdAt: number;
  expiresAt: number;
  lastAccessedAt: number;
  sizeBytes: number;
}

export type OriginCacheBucket = Record<string, CacheEntry>;
export type OriginCacheMap = Record<string, OriginCacheBucket>;

export interface OriginCacheStats {
  origin: string;
  entryCount: number;
  secretCount: number;
  totalBytes: number;
  nextExpiresAt: number | null;
}

export interface OriginCacheLimits {
  defaultTtlMs?: number;
  maxTtlMs?: number;
  maxKeysPerOrigin?: number;
  maxBytesPerOrigin?: number;
  maxTotalBytes?: number;
}

const encoder = new TextEncoder();

export function utf8ByteLength(input: string): number {
  return encoder.encode(input).byteLength;
}

export function isValidCacheKey(key: string): boolean {
  return typeof key === 'string' && key.length <= MAX_KEY_LENGTH && VALID_KEY_RE.test(key);
}

/**
 * Pure, per-origin isolated cache manager with TTL expiration, strict key validation,
 * byte-quota enforcement, and LRU eviction.
 *
 * Callers must pass the browser-verified sender origin (never a page-supplied string).
 */
export class OriginCacheManager {
  private readonly defaultTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly maxKeysPerOrigin: number;
  private readonly maxBytesPerOrigin: number;
  private readonly maxTotalBytes: number;

  constructor(limits: OriginCacheLimits = {}) {
    this.defaultTtlMs = limits.defaultTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxTtlMs = limits.maxTtlMs ?? MAX_CACHE_TTL_MS;
    this.maxKeysPerOrigin = limits.maxKeysPerOrigin ?? MAX_KEYS_PER_ORIGIN;
    this.maxBytesPerOrigin = limits.maxBytesPerOrigin ?? MAX_BYTES_PER_ORIGIN;
    this.maxTotalBytes = limits.maxTotalBytes ?? MAX_TOTAL_CACHE_BYTES;
  }

  private assertOrigin(origin: string): string {
    const norm = normalizeOrigin(origin);
    if (!norm || !isAllowedWebOrigin(norm)) {
      throw new Error(`Origin not allowed for cache: ${origin}`);
    }
    return norm;
  }

  private clone(map: OriginCacheMap): OriginCacheMap {
    const out: OriginCacheMap = {};
    for (const [origin, bucket] of Object.entries(map)) {
      if (bucket && typeof bucket === 'object') {
        out[origin] = { ...bucket };
      }
    }
    return out;
  }

  /**
   * Lazy read with expiration check. Returns `mutated: true` when an expired entry was purged.
   */
  get(
    map: OriginCacheMap,
    origin: string,
    key: string,
    now = Date.now(),
  ): {
    found: boolean;
    value?: unknown;
    envelope?: EncryptedPayloadV1;
    secret?: boolean;
    expiresAt?: number;
    map: OriginCacheMap;
    mutated: boolean;
  } {
    const norm = this.assertOrigin(origin);
    if (!isValidCacheKey(key)) {
      throw new Error(`Invalid cache key: ${key}`);
    }
    const next = this.clone(map);
    const bucket = next[norm];
    if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, key)) {
      return { found: false, map: next, mutated: false };
    }
    const entry = bucket[key]!;
    if (now >= entry.expiresAt) {
      delete bucket[key];
      if (Object.keys(bucket).length === 0) {
        delete next[norm];
      }
      return { found: false, map: next, mutated: true };
    }
    bucket[key] = { ...entry, lastAccessedAt: now };
    return {
      found: true,
      ...(entry.secret ? { secret: true, envelope: entry.envelope } : { secret: false, value: entry.value }),
      expiresAt: entry.expiresAt,
      map: next,
      mutated: true,
    };
  }

  /**
   * Writes a value (or encrypted envelope when `secret: true`) into the verified origin's
   * isolated bucket with clamped TTL, downgrade protection, and LRU eviction.
   */
  set(
    map: OriginCacheMap,
    origin: string,
    key: string,
    value: unknown,
    ttlMs?: number,
    now = Date.now(),
    secretOpts?: { secret?: boolean; envelope?: EncryptedPayloadV1 },
  ): { map: OriginCacheMap; entry: CacheEntry; evictedCount: number } {
    const norm = this.assertOrigin(origin);
    if (!isValidCacheKey(key)) {
      throw new Error(`Invalid cache key: ${key}`);
    }

    const effectiveTtl = ttlMs === undefined ? this.defaultTtlMs : ttlMs;
    if (typeof effectiveTtl !== 'number' || !Number.isFinite(effectiveTtl) || effectiveTtl <= 0) {
      throw new Error('TTL must be a positive finite number');
    }
    const clampedTtl = Math.min(effectiveTtl, this.maxTtlMs);

    const isSecret = Boolean(secretOpts?.secret);
    const existing = map[norm]?.[key];
    if (existing && now < existing.expiresAt && existing.secret && !isSecret) {
      throw new Error(`Cannot overwrite secret cache entry '${key}' with plaintext; delete it first`);
    }

    let entryPayload: Pick<CacheEntry, 'secret' | 'value' | 'envelope'>;
    let serialized: string | undefined;
    if (isSecret) {
      if (!secretOpts?.envelope) {
        throw new Error('Encrypted envelope is required when secret=true');
      }
      serialized = JSON.stringify(secretOpts.envelope);
      entryPayload = { secret: true, envelope: secretOpts.envelope };
    } else {
      serialized = JSON.stringify(value);
      if (serialized === undefined) {
        throw new Error('Cache value must be JSON-serializable');
      }
      entryPayload = { secret: false, value: JSON.parse(serialized) };
    }
    const sizeBytes = utf8ByteLength(key) + utf8ByteLength(serialized);
    if (sizeBytes > this.maxBytesPerOrigin) {
      throw new Error(`Cache entry exceeds per-origin limit (${this.maxBytesPerOrigin} bytes)`);
    }

    const swept = this.sweepExpired(map, now);
    const next = swept.map;
    let evictedCount = swept.removedCount;

    const bucket: OriginCacheBucket = next[norm] ? { ...next[norm] } : {};
    next[norm] = bucket;

    const entry: CacheEntry = {
      ...entryPayload,
      createdAt: now,
      expiresAt: now + clampedTtl,
      lastAccessedAt: now,
      sizeBytes,
    };

    // Replace existing key before checking quotas.
    bucket[key] = entry;

    // 1. Enforce max keys per origin (evict least-recently-used, never the newly written key).
    while (Object.keys(bucket).length > this.maxKeysPerOrigin) {
      const victimKey = this.findOldestKey(bucket, key);
      if (!victimKey) break;
      delete bucket[victimKey];
      evictedCount += 1;
    }

    // 2. Enforce max bytes per origin.
    while (this.bucketBytes(bucket) > this.maxBytesPerOrigin) {
      const victimKey = this.findOldestKey(bucket, key);
      if (!victimKey) break;
      delete bucket[victimKey];
      evictedCount += 1;
    }

    // 3. Enforce total cache byte limit across all origins (LRU globally, never the newly written key).
    while (this.totalBytes(next) > this.maxTotalBytes) {
      const victim = this.findGlobalOldest(next, norm, key);
      if (!victim) break;
      delete next[victim.origin]![victim.key];
      if (Object.keys(next[victim.origin]!).length === 0) {
        delete next[victim.origin];
      }
      evictedCount += 1;
    }

    return { map: next, entry, evictedCount };
  }

  delete(
    map: OriginCacheMap,
    origin: string,
    key: string,
  ): { map: OriginCacheMap; deleted: boolean } {
    const norm = this.assertOrigin(origin);
    if (!isValidCacheKey(key)) {
      throw new Error(`Invalid cache key: ${key}`);
    }
    const next = this.clone(map);
    const bucket = next[norm];
    if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, key)) {
      return { map: next, deleted: false };
    }
    delete bucket[key];
    if (Object.keys(bucket).length === 0) {
      delete next[norm];
    }
    return { map: next, deleted: true };
  }

  clearOrigin(
    map: OriginCacheMap,
    origin: string,
  ): { map: OriginCacheMap; removedCount: number } {
    const norm = normalizeOrigin(origin);
    const next = this.clone(map);
    if (!norm || !next[norm]) {
      return { map: next, removedCount: 0 };
    }
    const removedCount = Object.keys(next[norm]!).length;
    delete next[norm];
    return { map: next, removedCount };
  }

  sweepExpired(
    map: OriginCacheMap,
    now = Date.now(),
  ): { map: OriginCacheMap; removedCount: number } {
    const next: OriginCacheMap = {};
    let removedCount = 0;

    for (const [origin, bucket] of Object.entries(map)) {
      if (!bucket || typeof bucket !== 'object') continue;
      const kept: OriginCacheBucket = {};
      for (const [key, entry] of Object.entries(bucket)) {
        if (!entry || typeof entry.expiresAt !== 'number' || now >= entry.expiresAt) {
          removedCount += 1;
          continue;
        }
        kept[key] = entry;
      }
      if (Object.keys(kept).length > 0) {
        next[origin] = kept;
      }
    }

    return { map: next, removedCount };
  }

  statsForOrigin(map: OriginCacheMap, origin: string, now = Date.now()): OriginCacheStats {
    const norm = normalizeOrigin(origin);
    const bucket = norm ? map[norm] : undefined;
    if (!norm || !bucket) {
      return { origin: norm ?? origin, entryCount: 0, secretCount: 0, totalBytes: 0, nextExpiresAt: null };
    }
    let entryCount = 0;
    let secretCount = 0;
    let totalBytes = 0;
    let nextExpiresAt: number | null = null;
    for (const entry of Object.values(bucket)) {
      if (!entry || now >= entry.expiresAt) continue;
      entryCount += 1;
      if (entry.secret) secretCount += 1;
      totalBytes += entry.sizeBytes;
      if (nextExpiresAt === null || entry.expiresAt < nextExpiresAt) {
        nextExpiresAt = entry.expiresAt;
      }
    }
    return { origin: norm, entryCount, secretCount, totalBytes, nextExpiresAt };
  }

  allStats(map: OriginCacheMap, now = Date.now()): OriginCacheStats[] {
    return Object.keys(map)
      .map((origin) => this.statsForOrigin(map, origin, now))
      .filter((s) => s.entryCount > 0);
  }

  private bucketBytes(bucket: OriginCacheBucket): number {
    let sum = 0;
    for (const entry of Object.values(bucket)) sum += entry.sizeBytes;
    return sum;
  }

  private totalBytes(map: OriginCacheMap): number {
    let sum = 0;
    for (const bucket of Object.values(map)) sum += this.bucketBytes(bucket);
    return sum;
  }

  private findOldestKey(bucket: OriginCacheBucket, protectKey: string): string | null {
    let oldestKey: string | null = null;
    let oldestTs = Infinity;
    for (const [k, entry] of Object.entries(bucket)) {
      if (k === protectKey) continue;
      if (entry.lastAccessedAt < oldestTs) {
        oldestTs = entry.lastAccessedAt;
        oldestKey = k;
      }
    }
    return oldestKey;
  }

  private findGlobalOldest(
    map: OriginCacheMap,
    protectOrigin: string,
    protectKey: string,
  ): { origin: string; key: string } | null {
    let victim: { origin: string; key: string } | null = null;
    let oldestTs = Infinity;
    for (const [origin, bucket] of Object.entries(map)) {
      for (const [key, entry] of Object.entries(bucket)) {
        if (origin === protectOrigin && key === protectKey) continue;
        if (entry.lastAccessedAt < oldestTs) {
          oldestTs = entry.lastAccessedAt;
          victim = { origin, key };
        }
      }
    }
    return victim;
  }
}
