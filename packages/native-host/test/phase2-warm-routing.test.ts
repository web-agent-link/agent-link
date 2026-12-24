import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isResponseEnvelope,
  isStreamEventEnvelope,
  makeRequest,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';
import { NativeHostRouter } from '../src/router.js';
import type { WorkerTransport } from '../src/runtime/worker-pool.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('NativeHostRouter supports session.warm, zero-spawn Turn 1 & Turn 2 reuse, non-destructive cancel, health warmWorkers, and session.close', async () => {
  const home = tempDir('al-warm-home-');
  const ws = tempDir('al-warm-ws-');
  const sent: HostOutboundMessage[] = [];
  let createCalls = 0;
  let closedCalls = 0;
  let cancelTurnCalls = 0;
  let turnNum = 0;
  let resolveSlow!: () => void;
  let resolveSlowStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => {
    resolveSlowStarted = resolve;
  });

  const makeMockWorker = (): WorkerTransport => {
    let alive = true;
    return {
      kind: 'stream-json',
      pid: 7777,
      agentSessionId: 'cl_warm_1',
      get isAlive() {
        return alive;
      },
      async executeTurn(req) {
        turnNum += 1;
        req.onEvent({ type: 'session', sessionId: req.sessionId, agentSessionId: 'cl_warm_1' });
        if (req.prompt === 'slow') {
          resolveSlowStarted();
          await new Promise<void>((resolve) => {
            resolveSlow = resolve;
          });
          return { exitCode: 1, timedOut: false, cancelled: true, agentSessionId: 'cl_warm_1' };
        }
        req.onEvent({ type: 'delta', text: `turn${turnNum}:${req.prompt}` });
        return { exitCode: 0, timedOut: false, cancelled: false, agentSessionId: 'cl_warm_1' };
      },
      async cancelTurn() {
        cancelTurnCalls += 1;
        resolveSlow?.();
        return true;
      },
      async close() {
        alive = false;
        closedCalls += 1;
      },
    };
  };

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 4,
      maxWarmWorkers: 2,
      workerIdleTtlMs: 60_000,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock-claude' }),
    createWarmTransportFn: async () => {
      createCalls += 1;
      return makeMockWorker();
    },
  });

  try {
    // 1. Pre-warm before Turn 1
    await router.handleMessage(
      makeRequest('w1', 'session.warm', { agentId: 'claude', sessionId: 's_warm', cwd: ws }),
    );
    const warmResp = sent.find((m) => isResponseEnvelope(m) && m.id === 'w1');
    assert.ok(warmResp && isResponseEnvelope(warmResp) && warmResp.ok);
    assert.deepEqual(warmResp.data, { warmed: true, sessionId: 's_warm', transport: 'stream-json' });
    assert.equal(createCalls, 1);
    assert.equal(router.warmWorkerCount, 1);

    // 2. Turn 1 hits pre-warmed worker (still createCalls === 1!)
    await router.handleMessage(
      makeRequest('t1', 'chat.stream', { agentId: 'claude', sessionId: 's_warm', cwd: ws, prompt: 'hello' }),
    );
    assert.equal(createCalls, 1);
    assert.ok(sent.some((m) => isStreamEventEnvelope(m) && m.id === 't1' && m.event.type === 'delta' && m.event.text === 'turn1:hello'));

    // 3. Slow turn cancelled via run.cancel keeps warm worker alive
    const pSlow = router.handleMessage(
      makeRequest('t_slow', 'chat.stream', { agentId: 'claude', sessionId: 's_warm', cwd: ws, prompt: 'slow' }),
    );
    await slowStarted;
    const startedEv = sent.find((m) => isStreamEventEnvelope(m) && m.id === 't_slow' && m.event.type === 'run_started');
    assert.ok(startedEv && isStreamEventEnvelope(startedEv) && startedEv.event.type === 'run_started');
    await router.handleMessage(makeRequest('can1', 'run.cancel', { runId: startedEv.event.runId }));
    await pSlow;
    assert.equal(cancelTurnCalls, 1);
    assert.equal(router.warmWorkerCount, 1);

    // 4. Health reports warmWorkers and maxWarmWorkers
    await router.handleMessage(makeRequest('h1', 'health'));
    const h = sent.find((m) => isResponseEnvelope(m) && m.id === 'h1');
    assert.ok(h && isResponseEnvelope(h) && h.ok);
    assert.equal((h.data as { warmWorkers: number; maxWarmWorkers: number }).warmWorkers, 1);
    assert.equal((h.data as { warmWorkers: number; maxWarmWorkers: number }).maxWarmWorkers, 2);

    // 5. session.close evicts and terminates warm worker cleanly
    await router.handleMessage(makeRequest('cl1', 'session.close', { sessionId: 's_warm' }));
    const clResp = sent.find((m) => isResponseEnvelope(m) && m.id === 'cl1');
    assert.ok(clResp && isResponseEnvelope(clResp) && clResp.ok);
    assert.deepEqual(clResp.data, { closed: true, sessionId: 's_warm' });
    assert.equal(closedCalls, 1);
    assert.equal(router.warmWorkerCount, 0);

    await router.shutdown();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
