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
import { RunScheduler, SchedulerError, findGitRoot } from '../src/scheduler.js';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';
import { NativeHostRouter } from '../src/router.js';
import { loadHostConfig } from '../src/security.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('RunScheduler enforces global cap, per-agent cap, and non-HoL FIFO wakeup', async () => {
  const sched = new RunScheduler(
    { maxConcurrentRuns: 3, maxConcurrentPerAgent: 1, maxQueuedRuns: 4 },
    { findGitRootFn: async () => null },
  );

  const lClaude1 = await sched.acquire({
    runId: 'r_c1',
    hostReqId: 'h1',
    sessionKey: 's1',
    agentId: 'claude',
    cwd: '/repoA',
    isMutating: false,
  });

  const queuedReasons: string[] = [];
  let claude2Started = false;
  const pClaude2 = sched
    .acquire({
      runId: 'r_c2',
      hostReqId: 'h2',
      sessionKey: 's2',
      agentId: 'claude',
      cwd: '/repoB',
      isMutating: false,
      onQueued: (pos, reason) => queuedReasons.push(`${pos}:${reason}`),
    })
    .then((lease) => {
      claude2Started = true;
      return lease;
    });

  // Behind the queued claude run, a codex run must still acquire immediately (non-HoL!)
  const lCodex1 = await sched.acquire({
    runId: 'r_x1',
    hostReqId: 'h3',
    sessionKey: 's3',
    agentId: 'codex',
    cwd: '/repoA',
    isMutating: false,
  });

  assert.equal(claude2Started, false);
  assert.equal(sched.queuedCount, 1);
  assert.equal(queuedReasons[0], '1:agent_limit');

  lClaude1.release();
  const lClaude2 = await pClaude2;
  assert.equal(claude2Started, true);
  assert.equal(sched.queuedCount, 0);

  lCodex1.release();
  lClaude2.release();
  assert.equal(sched.activeCount, 0);
});

test('RunScheduler serializes parent/child and same-git-root writes while allowing parallel read-only runs', async () => {
  const repo = tempDir('al-sched-git-');
  const sub = path.join(repo, 'packages', 'client');
  const other = tempDir('al-sched-other-');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });

  try {
    assert.equal(await findGitRoot(sub), repo);

    const sched = new RunScheduler({
      maxConcurrentRuns: 4,
      maxConcurrentPerAgent: 4,
      maxQueuedRuns: 8,
      sameCwdWritePolicy: 'queue',
    });

    const lWriteRoot = await sched.acquire({
      runId: 'w1',
      hostReqId: 'h1',
      sessionKey: 's1',
      agentId: 'claude',
      cwd: repo,
      isMutating: true,
    });

    // Read-only run on the SAME repo must proceed in parallel
    const lRead = await sched.acquire({
      runId: 'ro1',
      hostReqId: 'h2',
      sessionKey: 's2',
      agentId: 'codex',
      cwd: sub,
      isMutating: false,
    });

    // Mutating run on /repo/packages/client MUST queue behind /repo write lock
    let subWriteStarted = false;
    const subReasons: string[] = [];
    const pSubWrite = sched
      .acquire({
        runId: 'w2',
        hostReqId: 'h3',
        sessionKey: 's3',
        agentId: 'codex',
        cwd: sub,
        isMutating: true,
        onQueued: (_pos, reason) => subReasons.push(reason),
      })
      .then((lease) => {
        subWriteStarted = true;
        return lease;
      });

    // Mutating run on unrelated repo MUST bypass w2 and start immediately (non-HoL!)
    const lOtherWrite = await sched.acquire({
      runId: 'w3',
      hostReqId: 'h4',
      sessionKey: 's4',
      agentId: 'gemini',
      cwd: other,
      isMutating: true,
    });

    assert.equal(subWriteStarted, false);
    assert.equal(subReasons[0], 'cwd_write_lock');

    lWriteRoot.release();
    const lSubWrite = await pSubWrite;
    assert.equal(subWriteStarted, true);

    lRead.release();
    lOtherWrite.release();
    lSubWrite.release();
    assert.equal(sched.activeCount, 0);

    // sameCwdWritePolicy: 'reject' rejects overlapping mutating runs immediately
    const rejectSched = new RunScheduler({
      maxConcurrentRuns: 4,
      maxConcurrentPerAgent: 4,
      maxQueuedRuns: 4,
      sameCwdWritePolicy: 'reject',
    });
    const rLock = await rejectSched.acquire({
      runId: 'rw1',
      hostReqId: 'rh1',
      sessionKey: 'rs1',
      agentId: 'claude',
      cwd: repo,
      isMutating: true,
    });
    await assert.rejects(
      () =>
        rejectSched.acquire({
          runId: 'rw2',
          hostReqId: 'rh2',
          sessionKey: 'rs2',
          agentId: 'codex',
          cwd: sub,
          isMutating: true,
        }),
      (err: unknown) => err instanceof SchedulerError && err.code === 'CONCURRENCY_LIMIT',
    );
    rLock.release();
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('RunScheduler handles queue overflow, cancel-while-queued, position re-indexing, and cancelByOrigin', async () => {
  const sched = new RunScheduler(
    { maxConcurrentRuns: 1, maxConcurrentPerAgent: 1, maxQueuedRuns: 2 },
    { findGitRootFn: async () => null },
  );

  const l1 = await sched.acquire({
    runId: 'r1',
    hostReqId: 'h1',
    sessionKey: 's1',
    originKey: 'o_1111111111111111',
    agentId: 'claude',
    cwd: '/ws',
    isMutating: false,
  });

  const positions: number[] = [];
  const p2 = sched.acquire({
    runId: 'r2',
    hostReqId: 'h2',
    sessionKey: 's2',
    originKey: 'o_1111111111111111',
    agentId: 'claude',
    cwd: '/ws',
    isMutating: false,
  });
  const p3 = sched.acquire({
    runId: 'r3',
    hostReqId: 'h3',
    sessionKey: 's3',
    originKey: 'o_2222222222222222',
    agentId: 'claude',
    cwd: '/ws',
    isMutating: false,
    onQueued: (pos) => positions.push(pos),
  });

  // Queue is now full (2/2) -> 4th request rejected with CONCURRENCY_LIMIT
  await assert.rejects(
    () =>
      sched.acquire({
        runId: 'r4',
        hostReqId: 'h4',
        sessionKey: 's4',
        agentId: 'claude',
        cwd: '/ws',
        isMutating: false,
      }),
    (err: unknown) => err instanceof SchedulerError && err.code === 'CONCURRENCY_LIMIT',
  );

  // Cancel queued r2 via origin revoke -> r3 re-indexes from position 2 to 1
  assert.deepEqual(sched.cancelByOrigin('o_1111111111111111'), ['r2']);
  await assert.rejects(
    () => p2,
    (err: unknown) => err instanceof SchedulerError && err.code === 'USER_CANCELLED',
  );
  assert.deepEqual(positions, [2, 1]);

  // Cancel queued r3 by requestId
  assert.equal(sched.cancel({ requestId: 'h3' }).wasQueued, true);
  await assert.rejects(
    () => p3,
    (err: unknown) => err instanceof SchedulerError && err.code === 'USER_CANCELLED',
  );
  assert.equal(sched.queuedCount, 0);

  l1.release();
});

test('adapter.isMutating detects read-only/plan vs mutating defaults and overrides', () => {
  const byId = new Map(createBuiltinAdapters().map((a) => [a.id, a]));
  assert.equal(byId.get('claude')!.isMutating!({ permissionMode: 'read-only' }, false), false);
  assert.equal(byId.get('claude')!.isMutating!({ permissionMode: 'default' }, false), true);
  assert.equal(
    byId.get('claude')!.isMutating!(
      { permissionMode: 'read-only', claude: { permissionModeOverride: 'acceptEdits' } },
      false,
    ),
    true,
  );
  assert.equal(
    byId.get('claude')!.isMutating!(
      { permissionMode: 'workspace-write', claude: { permissionModeOverride: 'plan' } },
      false,
    ),
    false,
  );
  assert.equal(
    byId.get('codex')!.isMutating!(
      { permissionMode: 'read-only', codex: { sandboxMode: 'workspace-write' } },
      false,
    ),
    true,
  );
  assert.equal(
    byId.get('gemini')!.isMutating!(
      { permissionMode: 'read-only', gemini: { approvalMode: 'auto_edit' } },
      false,
    ),
    true,
  );
});

test('NativeHostRouter queues bursts, emits run_queued, reports queuedRuns in health, and cancels queued runs', async () => {
  const home = tempDir('al-rsched-home-');
  const ws = tempDir('al-rsched-ws-');
  const sent: HostOutboundMessage[] = [];
  const resolvers = new Map<string, (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => void>();
  let resolveFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    resolveFirstStarted = resolve;
  });

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 1,
      maxConcurrentPerAgent: 1,
      maxQueuedRuns: 4,
      sameCwdWritePolicy: 'queue',
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(id, msg) {
      sent.push(msg);
      if (id === 'r1' && isStreamEventEnvelope(msg) && msg.event.type === 'run_started') {
        resolveFirstStarted();
      }
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock' }),
    spawnFn(spec) {
      const tag = spec.args.at(-1) ?? 'x';
      return {
        pid: 1,
        cancel() {
          resolvers.get(tag)?.({ exitCode: 1, timedOut: false, cancelled: true });
        },
        done: new Promise((resolve) => {
          resolvers.set(tag, resolve);
        }),
      };
    },
  });

  try {
    const cfg = loadHostConfig(ws, home);
    assert.equal(cfg.maxConcurrentRuns, 4);
    assert.equal(cfg.maxConcurrentPerAgent, 2);
    assert.equal(cfg.maxQueuedRuns, 16);
    assert.equal(cfg.sameCwdWritePolicy, 'queue');

    const p1 = router.handleMessage(makeRequest('r1', 'chat.stream', { agentId: 'claude', sessionId: 's1', prompt: 'one' }));
    await firstStarted;

    const p2 = router.handleMessage(makeRequest('r2', 'chat.stream', { agentId: 'claude', sessionId: 's2', prompt: 'two' }));
    await new Promise((r) => setTimeout(r, 15));

    const queuedEvent = sent.find((m) => isStreamEventEnvelope(m) && m.id === 'r2' && m.event.type === 'run_queued');
    assert.ok(queuedEvent && isStreamEventEnvelope(queuedEvent) && queuedEvent.event.type === 'run_queued');

    await router.handleMessage(makeRequest('h', 'health'));
    const health = sent.find((m) => isResponseEnvelope(m) && m.id === 'h');
    assert.ok(health && isResponseEnvelope(health) && health.ok);
    assert.equal((health.data as { queuedRuns: number }).queuedRuns, 1);

    await router.handleMessage(makeRequest('cancel_q', 'run.cancel', { runId: queuedEvent.event.runId }));
    await p2;
    assert.equal(router.queuedRunCount, 0);
    assert.ok(sent.some((m) => isStreamEventEnvelope(m) && m.id === 'r2' && m.event.type === 'error' && m.event.code === 'USER_CANCELLED'));

    resolvers.get('one')?.({ exitCode: 0, timedOut: false, cancelled: false });
    await p1;
    await router.flush();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
