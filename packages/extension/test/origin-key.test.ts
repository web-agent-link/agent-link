import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORIGIN_KEY_RE,
  isResponseEnvelope,
  makeRequest,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import {
  createOriginKeyResolver,
  deriveOriginKey,
  generateOriginSaltBase64,
  importOriginSaltKey,
} from '../src/core/origin-key.js';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';

function mockPort(origin: string) {
  const received: unknown[] = [];
  let disconnected = false;
  const port: RoutePort = {
    origin,
    postMessage: (msg) => received.push(msg),
    disconnect: () => {
      disconnected = true;
    },
  };
  return { port, received, isDisconnected: () => disconnected };
}

test('origin-key derives deterministic opaque HMAC keys per (salt, origin)', async () => {
  const saltA = generateOriginSaltBase64();
  const saltB = generateOriginSaltBase64();
  const keyA = await importOriginSaltKey(saltA);
  const keyB = await importOriginSaltKey(saltB);

  const k1 = await deriveOriginKey(keyA, 'https://App.Example.com/');
  const k2 = await deriveOriginKey(keyA, 'https://app.example.com');
  const kOtherOrigin = await deriveOriginKey(keyA, 'https://other.example.com');
  const kOtherSalt = await deriveOriginKey(keyB, 'https://app.example.com');

  assert.match(k1, ORIGIN_KEY_RE);
  assert.equal(k1, k2);
  assert.notEqual(k1, kOtherOrigin);
  assert.notEqual(k1, kOtherSalt);

  let loadCalls = 0;
  const resolver = createOriginKeyResolver(async () => {
    loadCalls += 1;
    return saltA;
  });
  const [r1, r2] = await Promise.all([
    resolver.get('https://app.example.com'),
    resolver.get('https://other.example.com'),
  ]);
  assert.equal(loadCalls, 1);
  assert.equal(r1, k1);
  assert.equal(r2, kOtherOrigin);
});

test('BridgeRouter strips spoofed originKey, injects verified originKey, blocks page origin.revoke, and sends internal origin.revoke', async () => {
  const sentToHost: RequestEnvelope[] = [];
  const saltKey = await importOriginSaltKey(generateOriginSaltBase64());
  const expectedA = await deriveOriginKey(saltKey, 'https://a.example.com');
  const expectedB = await deriveOriginKey(saltKey, 'https://b.example.com');

  const router = new BridgeRouter({
    extensionVersion: '0.2.1',
    getConsents: async () => ({
      'https://a.example.com': { origin: 'https://a.example.com', approved: true, updatedAt: 1 },
      'https://b.example.com': { origin: 'https://b.example.com', approved: true, updatedAt: 1 },
    }),
    getOriginKey: (origin) => deriveOriginKey(saltKey, origin),
    connectNative: () => ({
      postMessage: (m) => sentToHost.push(m as RequestEnvelope),
      disconnect: () => {},
    }),
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  const tabA = mockPort('https://a.example.com');
  const tabB = mockPort('https://b.example.com');
  router.registerPort(tabA.port);
  router.registerPort(tabB.port);

  // Spoofed originKey from Origin A must be overwritten with Origin A's HMAC key
  await router.handlePageMessage(tabA.port, {
    ...makeRequest('rA', 'chat.stream', { agentId: 'claude', prompt: 'hi' }),
    originKey: expectedB,
  });
  assert.equal(sentToHost[0]?.originKey, expectedA);

  // Page-originated origin.revoke must be denied
  await router.handlePageMessage(tabA.port, makeRequest('badRev', 'origin.revoke', { originKey: expectedB }));
  const badResp = tabA.received[0];
  assert.ok(isResponseEnvelope(badResp) && !badResp.ok && badResp.error?.code === 'ORIGIN_DENIED');

  // Revoke Origin A while Origin B remains active -> sends internal origin.revoke for expectedA
  await router.handlePageMessage(tabB.port, makeRequest('rB', 'chat.stream', { agentId: 'claude', prompt: 'keep' }));
  router.revokeOrigin('https://a.example.com');

  const revokeMsg = sentToHost.find((m) => m.type === 'origin.revoke');
  assert.ok(revokeMsg);
  assert.deepEqual(revokeMsg.payload, { originKey: expectedA });
  assert.equal(tabA.isDisconnected(), true);
  assert.equal(tabB.isDisconnected(), false);
});
