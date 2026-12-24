import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkerPool,
  computeWorkerFingerprint,
  hashMcpConfig,
  type WorkerDynamicConfig,
  type WorkerEvictReason,
  type WorkerTransport,
  type WorkerTurnOutcome,
  type WorkerTurnRequest,
} from '../src/runtime/worker-pool.js';

function createMockTransport(opts?: {
  pid?: number;
  agentSessionId?: string;
  updateResult?: boolean;
  onExecute?: (req: WorkerTurnRequest) => Promise<WorkerTurnOutcome>;
  onClose?: () => void;
}): WorkerTransport & { closed: boolean; updates: WorkerDynamicConfig[] } {
  let alive = true;
  const mock = {
    kind: 'stream-json' as const,
    pid: opts?.pid ?? 100,
    agentSessionId: opts?.agentSessionId,
    closed: false,
    updates: [] as WorkerDynamicConfig[],
    get isAlive() {
      return alive;
    },
    async executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
      if (opts?.onExecute) return opts.onExecute(req);
      req.onEvent({ type: 'delta', text: 'ok' });
      return { exitCode: 0, timedOut: false, cancelled: false, agentSessionId: mock.agentSessionId };
    },
    async cancelTurn() {
      return true;
    },
    async updateConfig(update: WorkerDynamicConfig) {
      mock.updates.push(update);
      return opts?.updateResult ?? false;
    },
    async close() {
      alive = false;
      mock.closed = true;
      opts?.onClose?.();
    },
  };
  return mock;
}

test('computeWorkerFingerprint ignores dynamic config changes and reacts to structural/MCP changes', () => {
  const base = computeWorkerFingerprint({
    agentId: 'claude',
    executable: '/usr/bin/claude',
    version: '2.0.0',
    cwd: '/repo',
    allowUnsafeModes: false,
    structuralOptions: { bare: true },
    mcpConfigHash: hashMcpConfig({ mcpServers: { docs: { url: 'https://a.local/mcp' } } }),
  });
  const same = computeWorkerFingerprint({
    agentId: 'claude',
    executable: '/usr/bin/claude',
    version: '2.0.0',
    cwd: '/repo',
    allowUnsafeModes: false,
    structuralOptions: { bare: true },
    mcpConfigHash: hashMcpConfig({ mcpServers: { docs: { url: 'https://a.local/mcp' } } }),
  });
  const changedMcp = computeWorkerFingerprint({
    agentId: 'claude',
    executable: '/usr/bin/claude',
    version: '2.0.0',
    cwd: '/repo',
    allowUnsafeModes: false,
    structuralOptions: { bare: true },
    mcpConfigHash: hashMcpConfig({ mcpServers: { docs: { url: 'https://b.local/mcp' } } }),
  });
  assert.equal(base, same);
  assert.notEqual(base, changedMcp);
});

test('WorkerPool reuses matching idle worker, applies dynamic updateConfig in-place, and recycles on fingerprint mismatch', async () => {
  const evictions: Array<{ key: string; reason: WorkerEvictReason }> = [];
  const pool = new WorkerPool({
    maxWarmWorkers: 2,
    workerIdleTtlMs: 60_000,
    onEvict: (entry, reason) => evictions.push({ key: entry.sessionKey, reason }),
  });

  const t1 = createMockTransport({ pid: 101, agentSessionId: 'cli_1', updateResult: true });
  let spawnCount = 0;

  try {
    // Turn 1: miss -> spawn t1
    const r1 = await pool.acquireOrCreate({
      sessionKey: 'o_1111111111111111__s1',
      originKey: 'o_1111111111111111',
      agentId: 'claude',
      fingerprint: 'fp1',
      dynamicConfig: { permissionMode: 'read-only', model: 'sonnet' },
      createTransport: async () => {
        spawnCount += 1;
        return t1;
      },
    });
    assert.ok(r1 && r1.hit === false);
    await pool.markIdle('o_1111111111111111__s1');

    // Turn 2: dynamic permissionMode/model change -> updateConfig succeeds, HIT in-place!
    const r2 = await pool.acquireOrCreate({
      sessionKey: 'o_1111111111111111__s1',
      originKey: 'o_1111111111111111',
      agentId: 'claude',
      fingerprint: 'fp1',
      dynamicConfig: { permissionMode: 'workspace-write', model: 'opus' },
      createTransport: async () => {
        spawnCount += 1;
        return createMockTransport({ pid: 999 });
      },
    });
    assert.ok(r2 && r2.hit === true && r2.dynamicUpdated === true);
    assert.equal(r2.entry.transport.pid, 101);
    assert.equal(spawnCount, 1);
    assert.deepEqual(t1.updates, [{ permissionMode: 'workspace-write', model: 'opus' }]);
    await pool.markIdle('o_1111111111111111__s1');

    // Turn 3: structural fingerprint mismatch -> recycles t1, carries agentSessionId 'cli_1' to replacement!
    let seenResumeId: string | undefined;
    const t2 = createMockTransport({ pid: 102, agentSessionId: 'cli_1' });
    const r3 = await pool.acquireOrCreate({
      sessionKey: 'o_1111111111111111__s1',
      originKey: 'o_1111111111111111',
      agentId: 'claude',
      fingerprint: 'fp2',
      dynamicConfig: { permissionMode: 'workspace-write', model: 'opus' },
      createTransport: async (resumeId) => {
        spawnCount += 1;
        seenResumeId = resumeId;
        return t2;
      },
    });
    assert.ok(r3 && r3.hit === false);
    assert.equal(seenResumeId, 'cli_1');
    assert.equal(t1.closed, true);
    assert.equal(evictions[0]?.reason, 'fingerprint');
  } finally {
    await pool.closeAll();
  }
});

test('WorkerPool enforces LRU idle eviction, never evicts busy workers, cleans TTL temp files, and supports evictByOrigin', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  let clock = 1_000;
  const cleanedPaths: string[] = [];
  const evictions: Array<{ key: string; reason: WorkerEvictReason }> = [];
  const pool = new WorkerPool({
    maxWarmWorkers: 2,
    workerIdleTtlMs: 5_000,
    now: () => clock,
    onEvict: (entry, reason) => evictions.push({ key: entry.sessionKey, reason }),
    cleanupFile: async (p) => {
      cleanedPaths.push(p);
    },
  });

  const tA = createMockTransport({ pid: 1 });
  const tB = createMockTransport({ pid: 2 });
  const tC = createMockTransport({ pid: 3 });

  await pool.acquireOrCreate({
    sessionKey: 'o_aaaaaaaaaaaaaaaa__s1',
    originKey: 'o_aaaaaaaaaaaaaaaa',
    agentId: 'claude',
    fingerprint: 'fp',
    dynamicConfig: {},
    cleanupPaths: ['/tmp/mcp-a.json'],
    createTransport: async () => tA,
  });
  await pool.markIdle('o_aaaaaaaaaaaaaaaa__s1'); // lastUsedAt = 1000 (oldest idle)

  clock = 2_000;
  await pool.acquireOrCreate({
    sessionKey: 'o_bbbbbbbbbbbbbbbb__s2',
    originKey: 'o_bbbbbbbbbbbbbbbb',
    agentId: 'claude',
    fingerprint: 'fp',
    dynamicConfig: {},
    cleanupPaths: ['/tmp/mcp-b.json'],
    createTransport: async () => tB,
  });
  // Keep B busy!

  // Adding C evicts oldest idle (A), NOT busy B
  clock = 3_000;
  const rC = await pool.acquireOrCreate({
    sessionKey: 'o_bbbbbbbbbbbbbbbb__s3',
    originKey: 'o_bbbbbbbbbbbbbbbb',
    agentId: 'codex',
    fingerprint: 'fp',
    dynamicConfig: {},
    cleanupPaths: ['/tmp/mcp-c.json'],
    createTransport: async () => tC,
  });
  assert.ok(rC);
  assert.equal(tA.closed, true);
  assert.equal(tB.closed, false);
  assert.deepEqual(cleanedPaths, ['/tmp/mcp-a.json']);
  assert.equal(evictions[0]?.reason, 'lru');

  // When both B and C are busy, pool returns null (fallback to ephemeral one-shot)
  const overflow = await pool.acquireOrCreate({
    sessionKey: 'o_cccccccccccccccc__s4',
    originKey: 'o_cccccccccccccccc',
    agentId: 'gemini',
    fingerprint: 'fp',
    dynamicConfig: {},
    createTransport: async () => createMockTransport({ pid: 4 }),
  });
  assert.equal(overflow, null);

  // Mark C idle, then advance TTL -> evicts C and cleans its temp mcp.json
  await pool.markIdle('o_bbbbbbbbbbbbbbbb__s3');
  t.mock.timers.tick(5_000);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(tC.closed, true);
  assert.ok(cleanedPaths.includes('/tmp/mcp-c.json'));
  assert.ok(evictions.some((e) => e.reason === 'ttl'));

  // evictByOrigin closes remaining worker B
  assert.equal(await pool.evictByOrigin('o_bbbbbbbbbbbbbbbb'), 1);
  assert.equal(tB.closed, true);
  assert.ok(cleanedPaths.includes('/tmp/mcp-b.json'));
});

test('WorkerPool retries once on pre-output crash of a warm hit, and surfaces error after output started', async () => {
  const pool = new WorkerPool({ maxWarmWorkers: 2, workerIdleTtlMs: 60_000 });

  try {
    // 1. Pre-output crash on warm hit -> retries once automatically!
    let turnNum = 0;
    const tPre = createMockTransport({
      pid: 10,
      agentSessionId: 'res_1',
      onExecute: async (req) => {
        turnNum += 1;
        if (turnNum === 1) {
          req.onEvent({ type: 'delta', text: 'turn1' });
          return { exitCode: 0, timedOut: false, cancelled: false };
        }
        return { exitCode: 1, timedOut: false, cancelled: false, crashed: true, errorMessage: 'EOF' };
      },
    });

    const a1 = await pool.acquireOrCreate({
      sessionKey: 's_pre',
      agentId: 'claude',
      fingerprint: 'fp',
      dynamicConfig: {},
      createTransport: async () => tPre,
    });
    assert.ok(a1);
    await pool.executeTurnWithRetry({
      acquired: a1,
      turn: { runId: 'r1', sessionId: 's_pre', prompt: 'hi', permissionMode: 'read-only', timeoutMs: 5_000, onEvent: () => {} },
      retryFresh: async () => {
        throw new Error('should not retry turn 1');
      },
    });

    const a2 = await pool.acquireOrCreate({
      sessionKey: 's_pre',
      agentId: 'claude',
      fingerprint: 'fp',
      dynamicConfig: {},
      createTransport: async () => tPre,
    });
    assert.ok(a2 && a2.hit === true);
    let retriedWith: string | undefined;
    const out2 = await pool.executeTurnWithRetry({
      acquired: a2,
      turn: { runId: 'r2', sessionId: 's_pre', prompt: 'hi2', permissionMode: 'read-only', timeoutMs: 5_000, onEvent: () => {} },
      retryFresh: async (resumeId) => {
        retriedWith = resumeId;
        return { exitCode: 0, timedOut: false, cancelled: false };
      },
    });
    assert.equal(retriedWith, 'res_1');
    assert.equal(out2.exitCode, 0);
    assert.equal(pool.get('s_pre'), undefined);

    // 2. Mid-output crash -> NO retry, worker evicted, clean crashed outcome returned
    const tMid = createMockTransport({
      pid: 20,
      onExecute: async (req) => {
        req.onEvent({ type: 'delta', text: 'partial-' });
        return { exitCode: 1, timedOut: false, cancelled: false, crashed: true, errorMessage: 'SIGSEGV' };
      },
    });
    const m1 = await pool.acquireOrCreate({
      sessionKey: 's_mid',
      agentId: 'claude',
      fingerprint: 'fp',
      dynamicConfig: {},
      createTransport: async () => tMid,
    });
    assert.ok(m1);
    await pool.markIdle('s_mid');
    const mHit = await pool.acquireOrCreate({
      sessionKey: 's_mid',
      agentId: 'claude',
      fingerprint: 'fp',
      dynamicConfig: {},
      createTransport: async () => tMid,
    });
    assert.ok(mHit && mHit.hit === true);
    let retryCalled = false;
    const outMid = await pool.executeTurnWithRetry({
      acquired: mHit,
      turn: { runId: 'r3', sessionId: 's_mid', prompt: 'hi3', permissionMode: 'read-only', timeoutMs: 5_000, onEvent: () => {} },
      retryFresh: async () => {
        retryCalled = true;
        return { exitCode: 0, timedOut: false, cancelled: false };
      },
    });
    assert.equal(retryCalled, false);
    assert.equal(outMid.crashed, true);
    assert.equal(outMid.errorMessage, 'SIGSEGV');
    assert.equal(pool.get('s_mid'), undefined);
  } finally {
    await pool.closeAll();
  }
});
