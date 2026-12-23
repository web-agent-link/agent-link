import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeError,
  makeErrorResponse,
  makeResponse,
  type AgentStreamEvent,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import { AgentLinkClient, AgentLinkError, type ClientTransport } from '../src/index.js';

function createMockTransport(handler: (req: RequestEnvelope, emit: (msg: unknown) => void) => void): ClientTransport {
  const listeners = new Set<(msg: unknown) => void>();
  return {
    post(message) {
      const req = message as RequestEnvelope;
      setImmediate(() => {
        handler(req, (out) => {
          for (const cb of listeners) cb(out);
        });
      });
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

test('detect distinguishes no-extension, needs-consent, no-host, and ready', async () => {
  // 1. No extension (silent transport -> timeout)
  const silent = new AgentLinkClient({
    detectTimeoutMs: 40,
    transport: { post() {}, subscribe: () => () => {} },
  });
  assert.equal((await silent.detect()).status, 'no-extension');
  silent.dispose();

  // 2. Needs consent
  const needsConsent = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      emit(makeResponse(req.id, { status: 'needs-consent', extensionVersion: '0.1.0' }));
    }),
  });
  assert.equal((await needsConsent.detect()).status, 'needs-consent');
  needsConsent.dispose();

  // 3. Host missing
  const noHost = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      if (req.type === 'detect') {
        emit(makeResponse(req.id, { status: 'ready', extensionVersion: '0.1.0' }));
      } else if (req.type === 'health') {
        emit(makeErrorResponse(req.id, makeError('HOST_MISSING', 'not installed')));
      }
    }),
  });
  assert.equal((await noHost.detect()).status, 'no-host');
  noHost.dispose();

  // 4. Ready
  const ready = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      if (req.type === 'detect') {
        emit(makeResponse(req.id, { status: 'ready', extensionVersion: '0.1.0' }));
      } else if (req.type === 'health') {
        emit(makeResponse(req.id, { ok: true, protocol: 'v1', version: '0.1.0', platform: 'win32', arch: 'x64', engine: 'ts', activeRuns: 0 }));
      }
    }),
  });
  const res = await ready.detect();
  assert.equal(res.status, 'ready');
  assert.equal(res.hostVersion, '0.1.0');
  ready.dispose();
});

test('streamChat delivers live events and AbortController triggers run.cancel', async () => {
  const seenCancel: string[] = [];
  const events: AgentStreamEvent[] = [];
  const controller = new AbortController();

  const client = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      if (req.type === 'chat.stream') {
        emit({ id: req.id, kind: 'event', event: { type: 'run_started', runId: 'r_42', agentId: 'claude', sessionId: 's_1' } });
        emit({ id: req.id, kind: 'event', event: { type: 'delta', text: 'chunk1 ' } });
        setTimeout(() => {
          emit({ id: req.id, kind: 'event', event: { type: 'done', exitCode: 0, durationMs: 25, sessionId: 's_1' } });
          emit(makeResponse(req.id, { runId: 'r_42', sessionId: 's_1', exitCode: 0, durationMs: 25 }));
        }, 25);
      } else if (req.type === 'run.cancel') {
        const p = req.payload as { runId: string };
        seenCancel.push(p.runId);
        emit(makeResponse(req.id, { cancelled: true, runId: p.runId }));
      }
    }),
  });

  const out = await client.streamChat(
    { agentId: 'claude', prompt: 'hello' },
    {
      signal: controller.signal,
      onEvent(ev) {
        events.push(ev);
        if (ev.type === 'delta') controller.abort();
      },
    },
  );

  assert.equal(out.runId, 'r_42');
  assert.deepEqual(seenCancel, ['r_42']);
  assert.equal(events[0]?.type, 'run_started');
  assert.equal(events[1]?.type, 'delta');
  client.dispose();
});

test('errors reject with typed AgentLinkError', async () => {
  const client = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      emit(makeErrorResponse(req.id, makeError('ORIGIN_DENIED', 'blocked')));
    }),
  });

  await assert.rejects(
    () => client.listAgents(),
    (err: unknown) => err instanceof AgentLinkError && err.code === 'ORIGIN_DENIED',
  );
  client.dispose();
});

test('concurrent runs stay isolated and malformed messages are ignored safely', async () => {
  const disconnected: string[] = [];
  const client = new AgentLinkClient({
    requestTimeoutMs: 500,
    onDisconnect(err) {
      disconnected.push(err.code);
    },
    transport: createMockTransport((req, emit) => {
      // Emit garbage / unrelated messages alongside real events
      emit(null);
      emit({ junk: true });
      emit({ id: 'unknown-id', ok: true, data: {} });
      const label = (req.payload as { prompt: string }).prompt;
      emit({ id: req.id, kind: 'event', event: { type: 'delta', text: `${label}-1 ` } });
      setTimeout(() => {
        emit({ id: req.id, kind: 'event', event: { type: 'delta', text: `${label}-2` } });
        emit(makeResponse(req.id, { runId: req.id, sessionId: label, exitCode: 0, durationMs: 10 }));
      }, label === 'A' ? 25 : 5);
    }),
  });

  const textA: string[] = [];
  const textB: string[] = [];
  await Promise.all([
    client.streamChat(
      { agentId: 'claude', prompt: 'A' },
      { onEvent: (e) => { if (e.type === 'delta') textA.push(e.text); } },
    ),
    client.streamChat(
      { agentId: 'codex', prompt: 'B' },
      { onEvent: (e) => { if (e.type === 'delta') textB.push(e.text); } },
    ),
  ]);

  assert.equal(textA.join(''), 'A-1 A-2');
  assert.equal(textB.join(''), 'B-1 B-2');
  assert.equal(disconnected.length, 0);
  client.dispose();
});

test('onDisconnect fires when host disconnects mid-request', async () => {
  let seenCode: string | null = null;
  const client = new AgentLinkClient({
    onDisconnect(err) {
      seenCode = err.code;
    },
    transport: createMockTransport((req, emit) => {
      emit(makeErrorResponse(req.id, makeError('DISCONNECTED', 'pipe closed', true)));
    }),
  });

  await assert.rejects(() => client.health(), (err: unknown) => err instanceof AgentLinkError && err.retryable === true);
  assert.equal(seenCode, 'DISCONNECTED');
  client.dispose();
});

test('client.cache forwards get/set/delete/clear requests with secret and ttlMs options', async () => {
  const seen: Array<{ type: string; payload: unknown }> = [];
  const client = new AgentLinkClient({
    transport: createMockTransport((req, emit) => {
      seen.push({ type: req.type, payload: req.payload });
      if (req.type === 'cache.set') {
        emit(makeResponse(req.id, { stored: true, secret: true, expiresAt: 123456 }));
      } else if (req.type === 'cache.get') {
        emit(makeResponse(req.id, { found: true, value: { token: 'abc' }, secret: true, expiresAt: 123456 }));
      } else if (req.type === 'cache.delete') {
        emit(makeResponse(req.id, { deleted: true }));
      } else if (req.type === 'cache.clear') {
        emit(makeResponse(req.id, { cleared: 1 }));
      }
    }),
  });

  const setRes = await client.cache.set('api_ctx', { token: 'abc' }, { secret: true, ttlMs: 86_400_000 });
  assert.deepEqual(setRes, { stored: true, secret: true, expiresAt: 123456 });

  const getRes = await client.cache.get<{ token: string }>('api_ctx');
  assert.equal(getRes.found, true);
  assert.equal(getRes.secret, true);
  assert.equal(getRes.value?.token, 'abc');

  const delRes = await client.cache.delete('api_ctx');
  assert.equal(delRes.deleted, true);

  const clrRes = await client.cache.clear();
  assert.equal(clrRes.cleared, 1);

  assert.deepEqual(seen, [
    { type: 'cache.set', payload: { key: 'api_ctx', value: { token: 'abc' }, ttlMs: 86_400_000, secret: true } },
    { type: 'cache.get', payload: { key: 'api_ctx' } },
    { type: 'cache.delete', payload: { key: 'api_ctx' } },
    { type: 'cache.clear', payload: undefined },
  ]);
  client.dispose();
});
