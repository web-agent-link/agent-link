import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isResponseEnvelope,
  makeError,
  makeErrorResponse,
  makeRequest,
  makeResponse,
  type CacheGetResult,
  type HostOutboundMessage,
  type RequestEnvelope,
  type VaultUnwrapKeyRequest,
  type VaultWrapKeyRequest,
} from '@web-agent-link/protocol';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';
import { OriginCacheManager, type OriginCacheMap } from '../src/core/origin-cache.js';
import {
  decryptSecret,
  encodeDekBase64,
  encryptSecret,
  generateDekBytes,
  importDekFromBase64,
  importDekKey,
} from '../src/core/secret-envelope.js';
import type { AuditLogEntry } from '../src/core/approval.js';

function createMockPort(origin: string) {
  const received: unknown[] = [];
  const port: RoutePort = {
    origin,
    postMessage: (m) => received.push(m),
    disconnect: () => {},
  };
  return { port, received };
}

/**
 * In-memory simulation of the native-host OS keystore contract (AES-256-GCM + AAD = origin label).
 */
async function createMockNativeVault(available = true) {
  const masterKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const enc = new TextEncoder();

  return async function handleNative(req: RequestEnvelope): Promise<HostOutboundMessage> {
    if (!available && (req.type === 'vault.wrapKey' || req.type === 'vault.unwrapKey')) {
      return makeErrorResponse(req.id, makeError('KEYSTORE_UNAVAILABLE', 'OS keystore unavailable'));
    }
    if (req.type === 'vault.wrapKey') {
      const p = req.payload as VaultWrapKeyRequest;
      const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
      const raw = Buffer.from(p.keyBase64, 'base64');
      const ct = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: enc.encode(`agentlink:dek:${p.origin}`) },
        masterKey,
        raw,
      );
      const blob = Buffer.concat([Buffer.from(iv), Buffer.from(ct)]);
      return makeResponse(req.id, { wrappedKeyBase64: blob.toString('base64') });
    }
    if (req.type === 'vault.unwrapKey') {
      const p = req.payload as VaultUnwrapKeyRequest;
      const blob = Buffer.from(p.wrappedKeyBase64, 'base64');
      const iv = blob.subarray(0, 12);
      const ct = blob.subarray(12);
      try {
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: enc.encode(`agentlink:dek:${p.origin}`) },
          masterKey,
          ct,
        );
        return makeResponse(req.id, { keyBase64: Buffer.from(plain).toString('base64') });
      } catch {
        return makeErrorResponse(req.id, makeError('EXEC_FAILED', 'Label mismatch or tampered wrapped key'));
      }
    }
    return makeErrorResponse(req.id, makeError('UNKNOWN_OP', req.type));
  };
}

test('Phase 6 security matrix: SW restart, tamper, transplant, downgrade, crypto-shred, and zero plaintext leak', async () => {
  const SECRET_VALUE = 'top-secret-bearer-token-9f8e7d6c5b4a';
  const originA = 'https://app-a.example.com';
  const originB = 'https://app-b.example.com';

  const nativeVault = await createMockNativeVault(true);
  const cacheMgr = new OriginCacheManager();
  let cacheStore: OriginCacheMap = {};
  const wrappedDeks: Record<string, string> = {};
  const dekMem = new Map<string, CryptoKey>();
  const audit: AuditLogEntry[] = [];

  async function unwrapDek(origin: string): Promise<CryptoKey | null> {
    const cached = dekMem.get(origin);
    if (cached) return cached;
    const wrapped = wrappedDeks[origin];
    if (!wrapped) return null;
    const res = await nativeVault(makeRequest('uw', 'vault.unwrapKey', { origin, wrappedKeyBase64: wrapped }));
    if (!isResponseEnvelope(res) || !res.ok || !res.data) throw new Error('unwrap failed');
    const key = await importDekFromBase64((res.data as { keyBase64: string }).keyBase64);
    dekMem.set(origin, key);
    return key;
  }

  async function getOrCreateDek(origin: string): Promise<CryptoKey> {
    const existing = await unwrapDek(origin);
    if (existing) return existing;
    const raw = generateDekBytes();
    const res = await nativeVault(makeRequest('w', 'vault.wrapKey', { origin, keyBase64: encodeDekBase64(raw) }));
    if (!isResponseEnvelope(res) || !res.ok || !res.data) throw new Error('wrap failed');
    wrappedDeks[origin] = (res.data as { wrappedKeyBase64: string }).wrappedKeyBase64;
    const key = await importDekKey(raw);
    raw.fill(0);
    dekMem.set(origin, key);
    return key;
  }

  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async () => ({
      [originA]: { origin: originA, approved: true, updatedAt: 1 },
      [originB]: { origin: originB, approved: true, updatedAt: 1 },
    }),
    connectNative: () => null,
    getLastHostError: () => null,
    setLastHostError: () => {},
    handleCacheRequest: async (origin, req) => {
      try {
        if (req.type === 'cache.set') {
          const p = req.payload as { key: string; value: unknown; secret?: boolean; ttlMs?: number };
          if (p.secret) {
            const dek = await getOrCreateDek(origin);
            const env = await encryptSecret(dek, origin, p.key, p.value);
            cacheStore = cacheMgr.set(cacheStore, origin, p.key, undefined, p.ttlMs, Date.now(), { secret: true, envelope: env }).map;
          } else {
            cacheStore = cacheMgr.set(cacheStore, origin, p.key, p.value, p.ttlMs).map;
          }
          audit.push({ timestamp: new Date().toISOString(), origin, action: 'cache.set', target: p.key, outcome: 'approved', detail: `secret=${Boolean(p.secret)}` });
          return makeResponse(req.id, { stored: true, secret: Boolean(p.secret) });
        }
        if (req.type === 'cache.get') {
          const p = req.payload as { key: string };
          const res = cacheMgr.get(cacheStore, origin, p.key);
          cacheStore = res.map;
          if (!res.found) return makeResponse<CacheGetResult>(req.id, { found: false });
          if (res.secret) {
            const dek = await unwrapDek(origin);
            if (!dek || !res.envelope) return makeErrorResponse(req.id, makeError('KEYSTORE_UNAVAILABLE', 'No DEK'));
            const val = await decryptSecret(dek, origin, p.key, res.envelope);
            return makeResponse<CacheGetResult>(req.id, { found: true, value: val, secret: true, expiresAt: res.expiresAt });
          }
          return makeResponse<CacheGetResult>(req.id, { found: true, value: res.value, secret: false, expiresAt: res.expiresAt });
        }
        return makeErrorResponse(req.id, makeError('UNKNOWN_OP', req.type));
      } catch (err) {
        return makeErrorResponse(req.id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : String(err)));
      }
    },
  });

  const tabA = createMockPort(originA);
  const tabB = createMockPort(originB);
  router.registerPort(tabA.port);
  router.registerPort(tabB.port);

  // 1. Store secret under origin A
  await router.handlePageMessage(tabA.port, makeRequest('s1', 'cache.set', { key: 'api_tok', value: { tok: SECRET_VALUE }, secret: true }));
  assert.ok(isResponseEnvelope(tabA.received.at(-1)) && (tabA.received.at(-1) as { ok: boolean }).ok);

  // 2. Zero plaintext leakage in persisted cache, wrapped DEKs, or audit logs
  assert.equal(JSON.stringify(cacheStore).includes(SECRET_VALUE), false);
  assert.equal(JSON.stringify(wrappedDeks).includes(SECRET_VALUE), false);
  assert.equal(JSON.stringify(audit).includes(SECRET_VALUE), false);

  // 3. Simulate MV3 service worker restart (clear in-memory DEKs) and verify unwrap + decrypt succeeds
  dekMem.clear();
  await router.handlePageMessage(tabA.port, makeRequest('g1', 'cache.get', { key: 'api_tok' }));
  const readAfterRestart = tabA.received.at(-1);
  assert.ok(isResponseEnvelope(readAfterRestart) && readAfterRestart.ok);
  assert.deepEqual((readAfterRestart.data as CacheGetResult).value, { tok: SECRET_VALUE });

  // 4. Cross-origin transplant attack: copy origin A's envelope into origin B's bucket
  const copiedEnv = cacheStore[originA]!.api_tok!.envelope!;
  cacheStore = cacheMgr.set(cacheStore, originB, 'api_tok', undefined, 60_000, Date.now(), { secret: true, envelope: copiedEnv }).map;
  await getOrCreateDek(originB); // distinct DEK for B
  await router.handlePageMessage(tabB.port, makeRequest('g_b', 'cache.get', { key: 'api_tok' }));
  const transplantRes = tabB.received.at(-1);
  assert.ok(isResponseEnvelope(transplantRes) && !transplantRes.ok);

  // 5. Downgrade attack: overwriting secret key with plaintext fails
  await router.handlePageMessage(tabA.port, makeRequest('down', 'cache.set', { key: 'api_tok', value: 'plain', secret: false }));
  const downRes = tabA.received.at(-1);
  assert.ok(isResponseEnvelope(downRes) && !downRes.ok);

  // 6. Page-port isolation: even approved origins cannot call vault.*
  await router.handlePageMessage(tabA.port, makeRequest('vp', 'vault.unwrapKey', { origin: originA, wrappedKeyBase64: wrappedDeks[originA] }));
  const vaultBlocked = tabA.received.at(-1);
  assert.ok(isResponseEnvelope(vaultBlocked) && !vaultBlocked.ok && vaultBlocked.error?.code === 'ORIGIN_DENIED');

  // 7. Crypto-shredding on revoke: deleting DEK makes copied ciphertext permanently unrecoverable
  const savedCopy = structuredClone(cacheStore[originA]!.api_tok!);
  dekMem.delete(originA);
  delete wrappedDeks[originA];
  cacheStore = { ...cacheStore, [originA]: { api_tok: savedCopy } };
  await router.handlePageMessage(tabA.port, makeRequest('g_shred', 'cache.get', { key: 'api_tok' }));
  const shreddedRes = tabA.received.at(-1);
  assert.ok(isResponseEnvelope(shreddedRes) && !shreddedRes.ok && shreddedRes.error?.code === 'KEYSTORE_UNAVAILABLE');
});
