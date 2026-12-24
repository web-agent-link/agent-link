import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { CodexAppServerPool, SharedCodexAppServer } from '../src/runtime/codex-app-server.js';
import { RunScheduler } from '../src/scheduler.js';
import { sweepStaleSessionDirs } from '../src/sessions.js';
import { WorktreeError, WorktreeManager } from '../src/worktrees.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Headerless mock `codex app-server` supporting multiple interleaved threads on 1 PID,
 * selective `turn/interrupt`, and intentional crash via prompt === 'CRASH_SERVER'.
 */
const MOCK_SHARED_CODEX_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextThread = 1;
let nextTurn = 1;
const activeTimers = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { serverInfo: { name: 'mock-shared-codex' } } });
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'thread/start') {
    const id = 'thr_' + (nextThread++);
    send({ id: msg.id, result: { thread: { id } } });
    return;
  }
  if (msg.method === 'thread/resume') {
    send({ id: msg.id, result: { thread: { id: msg.params.threadId } } });
    return;
  }
  if (msg.method === 'turn/start') {
    const threadId = msg.params.threadId;
    const turnId = 'turn_' + (nextTurn++);
    const text = msg.params.input?.[0]?.text || '';
    send({ id: msg.id, result: { turn: { id: turnId } } });

    if (text === 'CRASH_SERVER') {
      setTimeout(() => process.exit(42), 20);
      return;
    }

    if (text === 'SLOW') {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'start:' + threadId } });
      const t = setTimeout(() => {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: ':finished' } });
        send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' } } });
        activeTimers.delete(threadId);
      }, 2500);
      activeTimers.set(threadId, { timer: t, turnId });
      return;
    }

    // Staggered interleaved chunks across threads
    setTimeout(() => {
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd_' + threadId, command: 'echo ' + text } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'A:' + text + ':' } });
    }, text.includes('B') ? 5 : 20);
    setTimeout(() => {
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'B:' + text } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd_' + threadId, command: 'echo ' + text, exitCode: 0, aggregatedOutput: text } } });
      send({ method: 'turn/completed', params: { threadId, turnId, turn: { id: turnId, status: 'completed' }, usage: { inputTokens: 10, outputTokens: 5 } } });
    }, text.includes('B') ? 45 : 30);
    return;
  }
  if (msg.method === 'turn/interrupt') {
    const threadId = msg.params.threadId;
    const active = activeTimers.get(threadId);
    if (active) {
      clearTimeout(active.timer);
      activeTimers.delete(threadId);
      send({ id: msg.id, result: {} });
      send({ method: 'turn/completed', params: { threadId, turnId: active.turnId, turn: { id: active.turnId, status: 'interrupted' } } });
      return;
    }
    send({ id: msg.id, result: {} });
  }
});
`;

test('SharedCodexAppServer multiplexes 3 interleaved threads on 1 PID and isolates turn/interrupt', async () => {
  const cwd = tempDir('al-shared-codex-');
  try {
    const server = await SharedCodexAppServer.spawnAndInitialize(
      { executable: process.execPath, baseArgs: ['-e', MOCK_SHARED_CODEX_SCRIPT], originalPath: 'mock-codex' },
      cwd,
      { maxConcurrentTurns: 4 },
    );

    // Override args helper check: verify SharedCodexAppServer actually ran with node -e
    assert.ok(server.pid && server.pid > 0);
    const tA = await server.openThread({ cwd, permissionMode: 'read-only' });
    const tB = await server.openThread({ cwd, permissionMode: 'read-only' });
    const tC = await server.openThread({ cwd, permissionMode: 'read-only' });

    assert.equal(tA.pid, server.pid);
    assert.equal(tB.pid, server.pid);
    assert.equal(tC.pid, server.pid);

    const eventsA: AgentStreamEvent[] = [];
    const eventsB: AgentStreamEvent[] = [];
    const eventsC: AgentStreamEvent[] = [];

    const pA = tA.executeTurn({
      runId: 'rA',
      sessionId: 'sessA',
      prompt: 'SLOW',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: (e) => eventsA.push(e),
    });
    const pB = tB.executeTurn({
      runId: 'rB',
      sessionId: 'sessB',
      prompt: 'MSG_B',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: (e) => eventsB.push(e),
    });
    const pC = tC.executeTurn({
      runId: 'rC',
      sessionId: 'sessC',
      prompt: 'MSG_C',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: (e) => eventsC.push(e),
    });

    await new Promise((r) => setTimeout(r, 10));
    const cancelled = await tA.cancelTurn('rA');
    assert.equal(cancelled, true);

    const [outA, outB, outC] = await Promise.all([pA, pB, pC]);
    assert.equal(outA.cancelled, true);
    assert.equal(outB.cancelled, false);
    assert.equal(outB.exitCode, 0);
    assert.equal(outC.cancelled, false);
    assert.equal(outC.exitCode, 0);

    const deltaText = (evs: AgentStreamEvent[]) =>
      evs.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    assert.equal(deltaText(eventsA), `start:${tA.agentSessionId}`);
    assert.equal(deltaText(eventsB), 'A:MSG_B:B:MSG_B');
    assert.equal(deltaText(eventsC), 'A:MSG_C:B:MSG_C');

    // Verify tool events stayed scoped to their own threads
    const toolCmd = (evs: AgentStreamEvent[]) =>
      evs.find((e) => e.type === 'tool_use')?.summary;
    assert.equal(toolCmd(eventsB), 'echo MSG_B');
    assert.equal(toolCmd(eventsC), 'echo MSG_C');
    assert.equal(server.isAlive, true);

    await tA.close();
    await tB.close();
    await tC.close();
    assert.equal(server.isAlive, false);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('CodexAppServerPool isolates origins, spills at maxThreadsPerServer, and recovers from server crash', async () => {
  const cwd = tempDir('al-codex-pool-');
  const pool = new CodexAppServerPool({
    maxThreadsPerServer: 2,
    spawnServerFn: async (_resolved, dir, opts, onDead) =>
      SharedCodexAppServer.spawnAndInitialize(
        { executable: process.execPath, baseArgs: ['-e', MOCK_SHARED_CODEX_SCRIPT], originalPath: 'mock-codex' },
        dir,
        opts,
        onDead,
      ),
  });

  try {
    const resolved = { executable: process.execPath, baseArgs: [], originalPath: 'mock-codex' };
    const a1 = await pool.acquireThread({ originKey: 'o_1111111111111111', resolved, options: { cwd } });
    const a2 = await pool.acquireThread({ originKey: 'o_1111111111111111', resolved, options: { cwd } });
    const b1 = await pool.acquireThread({ originKey: 'o_2222222222222222', resolved, options: { cwd } });

    // Same origin shares 1 PID; different origin gets its own PID
    assert.equal(a1.pid, a2.pid);
    assert.notEqual(a1.pid, b1.pid);
    assert.equal(pool.serverCount, 2);

    // Hold 2 active turns on Origin A to force spill to a second server for thread 3
    const pA1 = a1.executeTurn({
      runId: 'ra1',
      sessionId: 'sa1',
      prompt: 'SLOW',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: () => {},
    });
    const pA2 = a2.executeTurn({
      runId: 'ra2',
      sessionId: 'sa2',
      prompt: 'SLOW',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: () => {},
    });
    const a3 = await pool.acquireThread({ originKey: 'o_1111111111111111', resolved, options: { cwd } });
    assert.notEqual(a3.pid, a1.pid);
    assert.equal(pool.serverCount, 3);

    await a1.cancelTurn('ra1');
    await a2.cancelTurn('ra2');
    await Promise.all([pA1, pA2]);

    // Crash Origin B's server and confirm clean recovery
    const crashOut = await b1.executeTurn({
      runId: 'rb_crash',
      sessionId: 'sb1',
      prompt: 'CRASH_SERVER',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: () => {},
    });
    assert.equal(crashOut.crashed, true);
    await new Promise((r) => setTimeout(r, 50));

    const bRecovered = await pool.acquireThread({
      originKey: 'o_2222222222222222',
      resolved,
      options: { cwd, agentSessionId: b1.agentSessionId },
    });
    assert.notEqual(bRecovered.pid, b1.pid);
    const recOut = await bRecovered.executeTurn({
      runId: 'rb_ok',
      sessionId: 'sb1',
      prompt: 'MSG_B',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: () => {},
    });
    assert.equal(recOut.exitCode, 0);

    // Evicting Origin A leaves Origin B running
    await pool.evictByOrigin('o_1111111111111111');
    assert.equal(a1.isAlive, false);
    assert.equal(bRecovered.isAlive, true);
    assert.equal(pool.serverCount, 1);

    await pool.closeAll();
    assert.equal(pool.serverCount, 0);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('WorktreeManager creates isolated git worktrees allowing parallel workspace-write runs and sweeps stale dirs', async () => {
  const home = tempDir('al-wt-home-');
  const repo = tempDir('al-wt-repo-');
  const nonGit = tempDir('al-wt-nongit-');
  const wtManager = new WorktreeManager({ agentlinkHome: home });

  try {
    // Non-git repo rejected clearly
    await assert.rejects(
      () => wtManager.ensureWorktree('o_1111111111111111__s0', nonGit),
      (err: unknown) => err instanceof WorktreeError && err.code === 'INVALID_REQUEST',
    );

    // Init minimal git repo with one commit
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo, stdio: 'ignore' });
    const sub = path.join(repo, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'index.ts'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const wt1 = await wtManager.ensureWorktree('o_aaaaaaaaaaaaaaaa__s1', sub);
    const wt2 = await wtManager.ensureWorktree('o_aaaaaaaaaaaaaaaa__s2', sub);
    assert.equal(wt1.created, true);
    assert.equal(wt2.created, true);
    assert.notEqual(wt1.cwd, wt2.cwd);
    assert.ok(wt1.cwd.endsWith(path.join('packages', 'app')));
    assert.ok(fs.existsSync(path.join(wt1.cwd, 'index.ts')));
    assert.ok(fs.existsSync(path.join(wt2.cwd, 'index.ts')));

    // Reusing existing sessionKey returns created: false
    const wt1Again = await wtManager.ensureWorktree('o_aaaaaaaaaaaaaaaa__s1', sub);
    assert.equal(wt1Again.created, false);
    assert.equal(wt1Again.cwd, wt1.cwd);

    // RunScheduler allows both isolated worktrees to hold workspace-write locks concurrently!
    const scheduler = new RunScheduler({ maxConcurrentRuns: 4, maxConcurrentPerAgent: 2, maxQueuedRuns: 0 });
    const lease1 = await scheduler.acquire({
      runId: 'w1',
      hostReqId: 'h1',
      sessionKey: 'o_aaaaaaaaaaaaaaaa__s1',
      agentId: 'codex',
      cwd: wt1.cwd,
      isMutating: true,
    });
    const lease2 = await scheduler.acquire({
      runId: 'w2',
      hostReqId: 'h2',
      sessionKey: 'o_aaaaaaaaaaaaaaaa__s2',
      agentId: 'claude',
      cwd: wt2.cwd,
      isMutating: true,
    });
    lease1.release();
    lease2.release();

    // Remove wt1 explicitly
    assert.equal(await wtManager.removeWorktree('o_aaaaaaaaaaaaaaaa__s1'), true);
    assert.equal(fs.existsSync(wt1.worktreeRoot), false);

    // Sweep wt2 via sweepStaleSessionDirs using future timestamp
    const future = Date.now() + 48 * 60 * 60 * 1000;
    const sweep = sweepStaleSessionDirs(home, 24 * 60 * 60 * 1000, future);
    assert.ok(sweep.removedWorktrees.includes('o_aaaaaaaaaaaaaaaa__s2'));
    assert.equal(fs.existsSync(wt2.worktreeRoot), false);
  } finally {
    await wtManager.removeAll().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGit, { recursive: true, force: true });
  }
});
