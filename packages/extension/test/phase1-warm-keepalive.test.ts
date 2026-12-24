import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeRequest,
  makeResponse,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import {
  BridgeRouter,
  DEFAULT_HOST_IDLE_DISCONNECT_MS,
  DEFAULT_KEEPALIVE_INTERVAL_MS,
  type RoutePort,
} from '../src/core/bridge-router.js';

function mockPort(origin: string) {
  const received: unknown[] = [];
  const port: RoutePort = {
    origin,
    postMessage: (msg) => received.push(msg),
    disconnect: () => {},
  };
  return { port, received };
}

test('BridgeRouter defaults match warm window and keepalive constants', () => {
  assert.equal(DEFAULT_HOST_IDLE_DISCONNECT_MS, 120_000);
  assert.equal(DEFAULT_KEEPALIVE_INTERVAL_MS, 25_000);
});

test('BridgeRouter holds nativePort warm during hostIdleDisconnectMs, pings on keepalive, resets timer on activity, and stops cleanly on expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  let connectCalls = 0;
  let disconnectCalls = 0;
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  const sentToHost: RequestEnvelope[] = [];

  const router = new BridgeRouter({
    extensionVersion: '0.2.1',
    hostIdleDisconnectMs: 60_000,
    keepaliveIntervalMs: 25_000,
    getConsents: async () => ({
      'https://app.example.com': { origin: 'https://app.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      connectCalls += 1;
      hostCallbacks = cbs;
      return {
        postMessage: (m) => sentToHost.push(m as RequestEnvelope),
        disconnect: () => {
          disconnectCalls += 1;
        },
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  try {
    const tab = mockPort('https://app.example.com');
    router.registerPort(tab.port);

    // Turn 1 completes -> host port MUST remain connected (warm!)
    await router.handlePageMessage(tab.port, makeRequest('r1', 'health'));
    const h1 = sentToHost[0]!.id;
    hostCallbacks.onMessage(makeResponse(h1, { ok: true }));
    assert.equal(router.isHostConnected, true);
    assert.equal(disconnectCalls, 0);

    // Advance 50s (past 2 keepalive ticks at 25s & 50s, before 60s idle disconnect)
    t.mock.timers.tick(50_000);
    assert.equal(router.isHostConnected, true);
    assert.equal(disconnectCalls, 0);
    assert.equal(sentToHost.filter((m) => m.type === 'ping').length, 2);

    // Turn 2 arrives at t=50s -> cancels idle disconnect timer and reuses same connection!
    await router.handlePageMessage(tab.port, makeRequest('r2', 'health'));
    assert.equal(connectCalls, 1, 'warm port must be reused without reconnecting');
    const h2 = sentToHost.find((m) => m.type === 'health' && m.id !== h1)!.id;

    // While active, keepalive keeps firing
    t.mock.timers.tick(25_000);
    assert.equal(disconnectCalls, 0);
    assert.equal(sentToHost.filter((m) => m.type === 'ping').length, 3);

    // Complete Turn 2 -> starts fresh 60s idle disconnect window
    hostCallbacks.onMessage(makeResponse(h2, { ok: true }));
    t.mock.timers.tick(59_999);
    assert.equal(router.isHostConnected, true);
    assert.equal(disconnectCalls, 0);

    // Reaching 60s idle disconnects host and stops all further keepalive pings
    t.mock.timers.tick(1);
    assert.equal(router.isHostConnected, false);
    assert.equal(disconnectCalls, 1);

    const pingsAtDisconnect = sentToHost.filter((m) => m.type === 'ping').length;
    t.mock.timers.tick(100_000);
    assert.equal(sentToHost.filter((m) => m.type === 'ping').length, pingsAtDisconnect, 'keepalive must stop once disconnected');
  } finally {
    router.dispose();
  }
});

test('BridgeRouter.dispose clears active idle and keepalive timers and disconnects cleanly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

  let disconnects = 0;
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  const sentToHost: RequestEnvelope[] = [];

  const router = new BridgeRouter({
    extensionVersion: '0.2.1',
    hostIdleDisconnectMs: 120_000,
    keepaliveIntervalMs: 25_000,
    getConsents: async () => ({
      'https://app.example.com': { origin: 'https://app.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return {
        postMessage: (m) => sentToHost.push(m as RequestEnvelope),
        disconnect: () => {
          disconnects += 1;
        },
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  const tab = mockPort('https://app.example.com');
  router.registerPort(tab.port);
  await router.handlePageMessage(tab.port, makeRequest('r1', 'health'));
  hostCallbacks.onMessage(makeResponse(sentToHost[0]!.id, { ok: true }));

  router.dispose();
  assert.equal(disconnects, 1);
  assert.equal(router.isHostConnected, false);

  t.mock.timers.tick(300_000);
  assert.equal(sentToHost.filter((m) => m.type === 'ping').length, 0);
});
