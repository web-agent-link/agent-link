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

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('run.cancel accepts requestId for both pre-spawn and active runs', async () => {
  const home = tempDir('al-canreq-home-');
  const ws = tempDir('al-canreq-ws-');
  const sent: HostOutboundMessage[] = [];
  let spawnCount = 0;
  let cancelCalled = false;
  let releaseResolve!: () => void;
  let gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let resolveRunDone!: (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => void;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
      if (isStreamEventEnvelope(msg) && msg.event.type === 'run_started') {
        resolveStarted();
      }
    },
    resolveExecAsyncFn: async () => {
      await gate;
      return { executable: process.execPath, baseArgs: [], originalPath: 'mock' };
    },
    spawnFn() {
      spawnCount += 1;
      return {
        pid: 100 + spawnCount,
        cancel() {
          cancelCalled = true;
          resolveRunDone({ exitCode: 1, timedOut: false, cancelled: true });
        },
        done: new Promise((resolve) => {
          resolveRunDone = resolve;
        }),
      };
    },
  });

  try {
    // 1. Pre-spawn cancel by requestId while awaiting resolveExecAsyncFn -> never spawns!
    const pPre = router.handleMessage(
      makeRequest('h_1', 'chat.stream', { agentId: 'claude', sessionId: 's_pre', prompt: 'abort me' }),
    );
    await new Promise((r) => setTimeout(r, 15));
    await router.handleMessage(makeRequest('c_pre', 'run.cancel', { requestId: 'h_1' }));
    releaseResolve();
    await pPre;

    assert.equal(spawnCount, 0, 'pre-spawn cancelled request must never spawn');
    assert.ok(sent.some((m) => isResponseEnvelope(m) && m.id === 'c_pre' && m.ok && (m.data as { cancelled: boolean }).cancelled === true));
    assert.ok(sent.some((m) => isStreamEventEnvelope(m) && m.id === 'h_1' && m.event.type === 'error' && m.event.code === 'USER_CANCELLED'));
    assert.ok(sent.some((m) => isResponseEnvelope(m) && m.id === 'h_1' && m.ok));

    // 2. Active run cancel by requestId after run_started
    gate = Promise.resolve();
    const pAct = router.handleMessage(
      makeRequest('h_2', 'chat.stream', { agentId: 'claude', sessionId: 's_act', prompt: 'run' }),
    );
    await started;
    await router.handleMessage(makeRequest('c_act', 'run.cancel', { requestId: 'h_2' }));
    await pAct;

    assert.equal(spawnCount, 1);
    assert.equal(cancelCalled, true);
    assert.ok(sent.some((m) => isResponseEnvelope(m) && m.id === 'c_act' && m.ok && (m.data as { cancelled: boolean }).cancelled === true));
    await router.flush();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
