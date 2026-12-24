import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPortInitMessage,
  makeResponse,
  type AgentStreamEvent,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import { AgentLinkClient, createFrameBatcher, type ClientTransport } from '../src/index.js';

test('AgentLinkClient uses MessageChannel fast-path with zero subsequent window postMessage dispatches', async () => {
  const listeners = new Set<(event: MessageEvent) => void>();
  const windowPosts: unknown[] = [];
  let transferredPort: MessagePort | null = null;

  const fakeWindow = {
    location: { origin: 'https://app.example.com' },
    postMessage(data: unknown, _origin: string, transfer?: Transferable[]) {
      windowPosts.push(data);
      if (isPortInitMessage(data) && transfer?.[0]) {
        transferredPort = transfer[0] as MessagePort;
      }
    },
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.delete(fn);
    },
  };

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  let client: AgentLinkClient | null = null;

  try {
    client = new AgentLinkClient();
    assert.equal(windowPosts.length, 1, 'only port-init handshake should use window.postMessage');
    assert.equal(isPortInitMessage(windowPosts[0]), true);
    assert.ok(transferredPort !== null);

    const extPort = transferredPort as MessagePort;
    extPort.onmessage = (event: MessageEvent) => {
      const req = event.data as RequestEnvelope;
      extPort.postMessage(makeResponse(req.id, { ok: true }));
    };
    extPort.start?.();

    const health = await client.health();
    assert.equal((health as { ok: boolean }).ok, true);
    assert.equal(windowPosts.length, 1, 'subsequent RPC must travel over MessagePort only');
    assert.equal(listeners.size, 0, 'window message listener must detach after first MessagePort reply');

    extPort.close();
  } finally {
    client?.dispose();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});

test('createFrameBatcher coalesces same-frame deltas, preserves structural order, and flushes cleanly', () => {
  const events: AgentStreamEvent[] = [];
  const scheduled = new Map<number, () => void>();
  let nextHandle = 1;

  const batcher = createFrameBatcher(
    (e) => events.push(e),
    (cb) => {
      const h = nextHandle++;
      scheduled.set(h, cb);
      return h;
    },
    (h) => scheduled.delete(h),
  );

  batcher.push({ type: 'delta', text: 'A' });
  batcher.push({ type: 'delta', text: 'B' });
  batcher.push({ type: 'delta', text: 'C' });
  assert.equal(events.length, 0);
  assert.equal(scheduled.size, 1);

  // Structural event flushes coalesced delta synchronously BEFORE tool_use
  batcher.push({ type: 'tool_use', name: 'Read' });
  assert.deepEqual(events, [
    { type: 'delta', text: 'ABC' },
    { type: 'tool_use', name: 'Read' },
  ]);

  // Switching thinking -> delta flushes thinking first
  batcher.push({ type: 'thinking', text: 'T1' });
  batcher.push({ type: 'thinking', text: 'T2' });
  batcher.push({ type: 'delta', text: 'D1' });
  assert.deepEqual(events[2], { type: 'thinking', text: 'T1T2' });

  // Run scheduled rAF callback -> flushes D1
  const pending = Array.from(scheduled.values());
  scheduled.clear();
  for (const cb of pending) cb();
  assert.deepEqual(events[3], { type: 'delta', text: 'D1' });
});

test('streamChat AbortSignal cancels a queued run immediately upon run_queued', async () => {
  let subscriber!: (msg: unknown) => void;
  const posted: RequestEnvelope[] = [];
  const transport: ClientTransport = {
    post(msg) {
      const req = msg as RequestEnvelope;
      posted.push(req);
      if (req.type === 'chat.stream') {
        setImmediate(() => {
          subscriber({
            id: req.id,
            kind: 'event',
            event: { type: 'run_queued', runId: 'r_q99', sessionId: 's1', position: 2, reason: 'global_limit' },
          });
        });
      } else if (req.type === 'run.cancel') {
        setImmediate(() => {
          subscriber(makeResponse(req.id, { cancelled: true, runId: 'r_q99' }));
          const chatReq = posted.find((p) => p.type === 'chat.stream')!;
          subscriber(makeResponse(chatReq.id, { runId: 'r_q99', sessionId: 's1', exitCode: 1, durationMs: 0 }));
        });
      }
    },
    subscribe(handler) {
      subscriber = handler;
      return () => {};
    },
  };

  const client = new AgentLinkClient({ transport });
  const ac = new AbortController();
  const seen: AgentStreamEvent[] = [];

  try {
    await client.streamChat(
      { agentId: 'claude', prompt: 'wait' },
      {
        signal: ac.signal,
        onEvent: (ev) => {
          seen.push(ev);
          if (ev.type === 'run_queued') ac.abort();
        },
      },
    );

    const cancel = posted.find((p) => p.type === 'run.cancel');
    assert.ok(cancel);
    assert.deepEqual(cancel.payload, { runId: 'r_q99' });
    assert.equal(seen[0]?.type, 'run_queued');
  } finally {
    client.dispose();
  }
});
