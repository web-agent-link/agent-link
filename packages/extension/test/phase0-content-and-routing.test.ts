import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isRequestEnvelope,
  isResponseEnvelope,
  isStreamEventEnvelope,
  makeRequest,
  makeResponse,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';
import { ContentRunTracker, estimateJsonByteLength } from '../src/core/content-state.js';

function mockPort(origin: string) {
  const received: unknown[] = [];
  const port: RoutePort = {
    origin,
    postMessage: (msg) => received.push(msg),
    disconnect: () => {},
  };
  return { port, received };
}

test('BridgeRouter isolates two tabs with identical 128-char request IDs using compact hostReqIds', async () => {
  const sentToHost: RequestEnvelope[] = [];
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };

  const router = new BridgeRouter({
    extensionVersion: '0.2.0',
    getConsents: async () => ({
      'https://tab-a.example.com': { origin: 'https://tab-a.example.com', approved: true, updatedAt: 1 },
      'https://tab-b.example.com': { origin: 'https://tab-b.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return {
        postMessage: (m) => sentToHost.push(m as RequestEnvelope),
        disconnect: () => {},
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  const longId = 'x'.repeat(128);
  const tabA = mockPort('https://tab-a.example.com');
  const tabB = mockPort('https://tab-b.example.com');
  router.registerPort(tabA.port);
  router.registerPort(tabB.port);

  await router.handlePageMessage(tabA.port, makeRequest(longId, 'chat.stream', { agentId: 'claude', prompt: 'A' }));
  await router.handlePageMessage(tabB.port, makeRequest(longId, 'chat.stream', { agentId: 'claude', prompt: 'B' }));

  assert.equal(sentToHost.length, 2);
  assert.ok(isRequestEnvelope(sentToHost[0]));
  assert.ok(isRequestEnvelope(sentToHost[1]));
  assert.ok(sentToHost[0]!.id.length <= 16);
  assert.ok(sentToHost[1]!.id.length <= 16);
  assert.notEqual(sentToHost[0]!.id, sentToHost[1]!.id);

  hostCallbacks.onMessage({ id: sentToHost[0]!.id, kind: 'event', event: { type: 'delta', text: 'A-data' } });
  hostCallbacks.onMessage({ id: sentToHost[1]!.id, kind: 'event', event: { type: 'delta', text: 'B-data' } });
  hostCallbacks.onDisconnect('Worker crashed');

  assert.ok(isStreamEventEnvelope(tabA.received[0]) && tabA.received[0].id === longId && tabA.received[0].event.type === 'delta' && tabA.received[0].event.text === 'A-data');
  assert.ok(isResponseEnvelope(tabA.received[1]) && tabA.received[1].id === longId && tabA.received[1].error?.code === 'DISCONNECTED');
  assert.ok(isStreamEventEnvelope(tabB.received[0]) && tabB.received[0].id === longId && tabB.received[0].event.type === 'delta' && tabB.received[0].event.text === 'B-data');
  assert.ok(isResponseEnvelope(tabB.received[1]) && tabB.received[1].id === longId && tabB.received[1].error?.code === 'DISCONNECTED');
});

test('BridgeRouter.unregisterPort sends run.cancel by runId (after queued/started) or requestId (pre-start)', async () => {
  const sentToHost: RequestEnvelope[] = [];
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };

  const router = new BridgeRouter({
    extensionVersion: '0.2.0',
    getConsents: async () => ({
      'https://app.example.com': { origin: 'https://app.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return {
        postMessage: (m) => sentToHost.push(m as RequestEnvelope),
        disconnect: () => {},
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  const tab = mockPort('https://app.example.com');
  router.registerPort(tab.port);

  // Stream 1: cancelled before run_started / run_queued arrives -> cancel by requestId
  await router.handlePageMessage(tab.port, makeRequest('p1', 'chat.stream', { agentId: 'claude', prompt: 'one' }));
  // Stream 2: cancelled after run_queued arrives -> cancel by runId
  await router.handlePageMessage(tab.port, makeRequest('p2', 'chat.stream', { agentId: 'claude', prompt: 'two' }));

  const h1 = sentToHost[0]!.id;
  const h2 = sentToHost[1]!.id;
  hostCallbacks.onMessage({
    id: h2,
    kind: 'event',
    event: { type: 'run_queued', runId: 'r_queued_2', sessionId: 's2', position: 1, reason: 'global_limit' },
  });

  router.unregisterPort(tab.port);

  const cancels = sentToHost.filter((m) => m.type === 'run.cancel');
  assert.equal(cancels.length, 2);
  assert.deepEqual(cancels[0]?.payload, { requestId: h1 });
  assert.deepEqual(cancels[1]?.payload, { runId: 'r_queued_2' });
});

test('ContentRunTracker isolates parallel runs and drains in-flight requests on disconnect', () => {
  const tracker = new ContentRunTracker();
  tracker.trackRequest('req_1');
  tracker.trackRequest('req_2');
  tracker.trackRequest('req_3');

  tracker.observeInbound({
    id: 'req_1',
    kind: 'event',
    event: { type: 'run_started', runId: 'r1', agentId: 'claude', sessionId: 's1' },
  });
  tracker.observeInbound({
    id: 'req_2',
    kind: 'event',
    event: { type: 'run_queued', runId: 'r2', sessionId: 's2', position: 1, reason: 'global_limit' },
  });
  assert.deepEqual(tracker.activeRunIds().sort(), ['r1', 'r2']);

  // Finishing req_1 must NOT wipe req_2's beforeunload tracking
  tracker.observeInbound({
    id: 'req_1',
    kind: 'event',
    event: { type: 'done', exitCode: 0, durationMs: 10, sessionId: 's1' },
  });
  tracker.observeInbound(makeResponse('req_1', { runId: 'r1', sessionId: 's1', exitCode: 0, durationMs: 10 }));
  assert.deepEqual(tracker.activeRunIds(), ['r2']);

  // SW disconnect returns every still-in-flight request (including req_3 which never got run_started)
  assert.deepEqual(tracker.drainOnDisconnect().sort(), ['req_2', 'req_3']);
  assert.deepEqual(tracker.activeRunIds(), []);
  assert.deepEqual(tracker.drainOnDisconnect(), []);
});

test('estimateJsonByteLength handles UTF-8, escapes, and short-circuits above limit', () => {
  const sample = {
    ascii: 'hello',
    escaped: 'quote " and \\ slash\nline',
    unicode: '日本語 🚀',
    nums: [1, 2, 3.5, true, false, null],
  };
  const exact = Buffer.byteLength(JSON.stringify(sample), 'utf8');
  const est = estimateJsonByteLength(sample, 1024);
  assert.ok(est >= exact, `expected estimate ${est} >= exact ${exact}`);
  assert.ok(est <= exact + 16);

  const huge = { text: 'A'.repeat(10_000) };
  assert.ok(estimateJsonByteLength(huge, 100) > 100);
});
