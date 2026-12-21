import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRequest, makeResponse, isResponseEnvelope, isStreamEventEnvelope } from '@web-agent-link/protocol';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';
import type { ConsentMap } from '../src/core/consent.js';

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

test('BridgeRouter blocks unapproved origin from connecting native host and opens consent prompt', async () => {
  let connectCalls = 0;
  const consentPrompts: string[] = [];
  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async (): Promise<ConsentMap> => ({}),
    connectNative: () => {
      connectCalls += 1;
      return null;
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
    onConsentRequested: (o) => consentPrompts.push(o),
  });

  const tab = mockPort('https://app.example.com');
  await router.handlePageMessage(tab.port, makeRequest('d1', 'consent.request'));
  await router.handlePageMessage(tab.port, makeRequest('a1', 'agents.list'));

  assert.equal(connectCalls, 0);
  assert.deepEqual(consentPrompts, ['https://app.example.com']);
  const err = tab.received[1];
  assert.ok(isResponseEnvelope(err) && !err.ok && err.error?.code === 'ORIGIN_DENIED');
});

test('BridgeRouter isolates two tabs streaming simultaneously and releases host when idle', async () => {
  let hostDisconnected = false;
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  const sentToHost: Array<{ id: string }> = [];

  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async () => ({
      'https://tab-a.example.com': { origin: 'https://tab-a.example.com', approved: true, updatedAt: 1 },
      'https://tab-b.example.com': { origin: 'https://tab-b.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return {
        postMessage: (m) => sentToHost.push(m as { id: string }),
        disconnect: () => {
          hostDisconnected = true;
        },
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  const tabA = mockPort('https://tab-a.example.com');
  const tabB = mockPort('https://tab-b.example.com');
  router.registerPort(tabA.port);
  router.registerPort(tabB.port);

  await router.handlePageMessage(tabA.port, makeRequest('reqA', 'chat.stream', { agentId: 'claude', prompt: 'A' }));
  await router.handlePageMessage(tabB.port, makeRequest('reqB', 'chat.stream', { agentId: 'codex', prompt: 'B' }));

  hostCallbacks.onMessage({ id: 'reqA', kind: 'event', event: { type: 'delta', text: 'only-A' } });
  hostCallbacks.onMessage({ id: 'reqB', kind: 'event', event: { type: 'delta', text: 'only-B' } });
  hostCallbacks.onMessage(makeResponse('reqA', { done: true }));
  hostCallbacks.onMessage(makeResponse('reqB', { done: true }));

  assert.equal(tabA.received.length, 2);
  assert.ok(isStreamEventEnvelope(tabA.received[0]) && tabA.received[0].event.type === 'delta' && tabA.received[0].event.text === 'only-A');
  assert.equal(tabB.received.length, 2);
  assert.ok(isStreamEventEnvelope(tabB.received[0]) && tabB.received[0].event.type === 'delta' && tabB.received[0].event.text === 'only-B');
  assert.equal(hostDisconnected, true, 'native host should disconnect when no active routes remain');
});

test('BridgeRouter surfaces HOST_MISSING cleanly and revokeOrigin force-closes active ports', async () => {
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  let lastErr: string | null = null;
  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async () => ({
      'https://ok.example.com': { origin: 'https://ok.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return { postMessage: () => {}, disconnect: () => {} };
    },
    getLastHostError: () => lastErr,
    setLastHostError: (e) => {
      lastErr = e;
    },
  });

  const tab = mockPort('https://ok.example.com');
  router.registerPort(tab.port);
  await router.handlePageMessage(tab.port, makeRequest('r1', 'health'));
  hostCallbacks.onDisconnect('Specified native messaging host not found.');
  assert.ok(isResponseEnvelope(tab.received[0]) && !tab.received[0].ok && tab.received[0].error?.code === 'HOST_MISSING');

  // Revoke closes active port immediately and rejects in-flight route
  await router.handlePageMessage(tab.port, makeRequest('r2', 'chat.stream', { agentId: 'claude', prompt: 'hi' }));
  const closedCount = router.revokeOrigin('https://ok.example.com');
  assert.equal(closedCount, 1);
  assert.equal(tab.isDisconnected(), true);
  const revokedMsg = tab.received[1];
  assert.ok(isResponseEnvelope(revokedMsg) && !revokedMsg.ok && revokedMsg.error?.code === 'ORIGIN_DENIED');
});
