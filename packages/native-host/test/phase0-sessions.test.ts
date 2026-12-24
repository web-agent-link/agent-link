import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isResponseEnvelope, isStreamEventEnvelope, makeRequest, type HostOutboundMessage } from '@web-agent-link/protocol';
import { SessionStore } from '../src/sessions.js';
import { NativeHostRouter } from '../src/router.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SessionStore skips unchanged upserts, debounces rapid writes, and retries transient Windows rename errors', async () => {
  const home = tempDir('al-sess-deb-');
  let renameAttempts = 0;
  let injectedFailures = 2;

  try {
    const store = new SessionStore(home, {
      debounceMs: 30,
      async renameFn(oldPath, newPath) {
        renameAttempts += 1;
        if (injectedFailures > 0) {
          injectedFailures -= 1;
          const err = Object.assign(new Error('transient lock'), { code: renameAttempts === 1 ? 'EPERM' : 'EBUSY' });
          throw err;
        }
        await fs.promises.rename(oldPath, newPath);
      },
    });

    // Rapid burst of distinct updates should coalesce into a single flush
    store.upsert({ sessionId: 's1', agentId: 'claude', agentSessionId: 'c1', cwd: '/ws' });
    store.upsert({ sessionId: 's1', agentId: 'claude', agentSessionId: 'c2', cwd: '/ws' });
    store.upsert({ sessionId: 's1', agentId: 'claude', agentSessionId: 'c3', cwd: '/ws', skillIds: ['sk1'] });
    assert.equal(store.get('s1')?.agentSessionId, 'c3');

    await store.flush();
    // 2 transient failures + 1 success = 3 attempts for a single logical snapshot write
    assert.equal(renameAttempts, 3);
    assert.equal(fs.existsSync(store.filePath), true);

    // Repeating an identical upsert must NOT trigger another write
    const r1 = store.get('s1')!;
    const r2 = store.upsert({ sessionId: 's1', agentId: 'claude', agentSessionId: 'c3', cwd: '/ws', skillIds: ['sk1'] });
    assert.equal(r2, r1);
    await store.flush();
    assert.equal(renameAttempts, 3, 'unchanged upsert must skip disk flush');

    // delete() marks dirty and persists cleanly
    assert.equal(store.delete('s1'), true);
    assert.equal(store.delete('s1'), false);
    await store.flush();
    assert.equal(renameAttempts, 4);

    const reloaded = new SessionStore(home);
    assert.equal(reloaded.list().length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('NativeHostRouter.cancelAll clears activeSessions so the same session can restart immediately', async () => {
  const home = tempDir('al-cancelall-home-');
  const ws = tempDir('al-cancelall-ws-');
  const sent: HostOutboundMessage[] = [];
  let resolveRun1!: (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => void;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let spawnCount = 0;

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
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock' }),
    spawnFn() {
      spawnCount += 1;
      if (spawnCount === 1) {
        return {
          pid: 1,
          cancel() {},
          done: new Promise((resolve) => {
            resolveRun1 = resolve;
          }),
        };
      }
      return {
        pid: 2,
        cancel() {},
        done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
      };
    },
  });

  try {
    const p1 = router.handleMessage(
      makeRequest('r1', 'chat.stream', { agentId: 'claude', sessionId: 'reuse_me', prompt: 'hang' }),
    );
    await started;

    // Simulate cancelAll() before run1.done settles
    router.cancelAll();
    assert.equal(router.activeRunCount, 0);

    // Same sessionId must be accepted immediately without CONCURRENCY_LIMIT
    await router.handleMessage(
      makeRequest('r2', 'chat.stream', { agentId: 'claude', sessionId: 'reuse_me', prompt: 'fresh' }),
    );
    const resp2 = sent.find((m) => isResponseEnvelope(m) && m.id === 'r2');
    assert.ok(resp2 && isResponseEnvelope(resp2) && resp2.ok === true);

    resolveRun1({ exitCode: 1, timedOut: false, cancelled: true });
    await p1;
    await router.flush();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
