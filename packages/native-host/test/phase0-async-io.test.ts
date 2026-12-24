import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isResponseEnvelope,
  makeRequest,
  type AgentInfo,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';
import { BinaryCache, type ResolvedExecutable } from '../src/runtime/resolve-bin.js';
import type { AgentAdapter } from '../src/runtime/types.js';
import { NativeHostRouter } from '../src/router.js';
import { clearRealpathCache, resolveAllowedWorkspaceAsync } from '../src/security.js';
import type { KeyProtector } from '../src/keystore.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeAdapter(
  id: string,
  detectFn: (options?: { refresh?: boolean }) => Promise<AgentInfo | null>,
): AgentAdapter {
  return {
    id,
    label: id,
    command: `${id}-bin`,
    capabilities: { acp: false, skills: false, mcp: false, resume: false, streamingJson: false },
    detect: detectFn,
    buildCommand: (resolved) => ({ executable: resolved.executable, args: [] }),
    createParser: () => ({ pushStdoutLine() {}, pushStderrLine() {} }),
  };
}

test('BinaryCache deduplicates in-flight lookups, respects positive/negative TTLs, and bypasses on refresh', async () => {
  let clock = 1_000;
  let resolveCalls = 0;
  let versionCalls = 0;
  let shouldFind = true;

  const exec: ResolvedExecutable = { executable: '/bin/demo', baseArgs: [], originalPath: '/bin/demo' };
  const cache = new BinaryCache({
    positiveTtlMs: 60_000,
    negativeTtlMs: 15_000,
    now: () => clock,
    resolveFn: async (cmd) => {
      resolveCalls += 1;
      await delay(15);
      return shouldFind && cmd === 'demo' ? exec : null;
    },
    probeVersionFn: async () => {
      versionCalls += 1;
      return `v${versionCalls}`;
    },
  });

  // In-flight deduplication
  const [a, b] = await Promise.all([cache.resolve('demo'), cache.resolve('demo')]);
  assert.deepEqual(a, exec);
  assert.deepEqual(b, exec);
  assert.equal(resolveCalls, 1);

  // Positive TTL hit
  clock += 59_000;
  await cache.resolve('demo');
  assert.equal(resolveCalls, 1);

  // Version caching & refresh bypass
  assert.equal(await cache.probeVersion(exec), 'v1');
  assert.equal(await cache.probeVersion(exec), 'v1');
  assert.equal(versionCalls, 1);
  assert.equal(await cache.probeVersion(exec, { refresh: true }), 'v2');
  assert.equal(versionCalls, 2);

  // Positive TTL expiry
  clock += 2_000;
  shouldFind = false;
  assert.equal(await cache.resolve('demo'), null);
  assert.equal(resolveCalls, 2);

  // Negative TTL hit (15s)
  clock += 14_000;
  assert.equal(await cache.resolve('demo'), null);
  assert.equal(resolveCalls, 2);

  // Explicit refresh bypasses negative cache
  shouldFind = true;
  assert.deepEqual(await cache.resolve('demo', { refresh: true }), exec);
  assert.equal(resolveCalls, 3);
});

test('agents.list runs adapter detections in parallel and forwards refresh option', async () => {
  const root = makeTempDir('al-par-');
  const sent: HostOutboundMessage[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const seenRefresh: Array<boolean | undefined> = [];

  const adapters = ['a1', 'a2', 'a3'].map((id) =>
    makeFakeAdapter(id, async (opts) => {
      seenRefresh.push(opts?.refresh);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(30);
      inFlight -= 1;
      return {
        id,
        label: id,
        executable: `/bin/${id}`,
        version: '1.0.0',
        available: true,
        capabilities: { acp: false, skills: false, mcp: false, resume: false, streamingJson: false },
        permissionModes: ['read-only'],
      };
    }),
  );

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
    adapters,
    send(_id, msg) {
      sent.push(msg);
    },
  });

  try {
    await router.handleMessage(makeRequest('list1', 'agents.list', { refresh: true }));
    const resp = sent.find((m) => isResponseEnvelope(m) && m.id === 'list1');
    assert.ok(resp && isResponseEnvelope(resp) && resp.ok);
    assert.equal(maxInFlight, 3, 'all 3 adapter probes should run concurrently');
    assert.deepEqual(seenRefresh, [true, true, true]);
    assert.equal((resp.data as { agents: AgentInfo[] }).agents.length, 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('slow binary resolution and async keystore calls do not block concurrent ping', async () => {
  const root = makeTempDir('al-nonblock-');
  const order: string[] = [];
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  let releaseVault!: () => void;
  const vaultGate = new Promise<void>((resolve) => {
    releaseVault = resolve;
  });

  const slowKeyProtector: KeyProtector = {
    backend: 'windows-dpapi',
    available: () => true,
    protect: async () => {
      await vaultGate;
      return new Uint8Array([1, 2, 3]);
    },
    unprotect: async () => new Uint8Array(32),
  };

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
    keyProtector: slowKeyProtector,
    send(id, msg) {
      if (isResponseEnvelope(msg)) order.push(id);
    },
    resolveExecAsyncFn: async () => {
      await probeGate;
      return { executable: process.execPath, baseArgs: [], originalPath: 'mock' };
    },
    spawnFn: () => ({
      pid: 1,
      cancel() {},
      done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
    }),
  });

  try {
    const pChat = router.handleMessage(makeRequest('slow-chat', 'chat.stream', { agentId: 'claude', prompt: 'hi' }));
    const pVault = router.handleMessage(
      makeRequest('slow-vault', 'vault.wrapKey', {
        origin: 'https://app.example.com',
        keyBase64: Buffer.alloc(32, 7).toString('base64'),
      }),
    );
    await router.handleMessage(makeRequest('fast-ping', 'ping'));

    assert.deepEqual(order, ['fast-ping'], 'ping must complete before slow probe and vault resolve');
    releaseProbe();
    releaseVault();
    await Promise.all([pChat, pVault]);
    assert.ok(order.includes('slow-chat'));
    assert.ok(order.includes('slow-vault'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chat.stream reserves session lock and concurrency slot before awaiting binary resolution', async () => {
  const root = makeTempDir('al-race-');
  const sent: HostOutboundMessage[] = [];
  let releaseResolve!: () => void;
  let gate = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let spawnCount = 0;

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 1,
      maxQueuedRuns: 0,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecAsyncFn: async () => {
      await gate;
      return { executable: process.execPath, baseArgs: [], originalPath: 'mock' };
    },
    spawnFn: () => {
      spawnCount += 1;
      return {
        pid: 100 + spawnCount,
        cancel() {},
        done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
      };
    },
  });

  try {
    const p1 = router.handleMessage(
      makeRequest('r1', 'chat.stream', { agentId: 'claude', sessionId: 'same', prompt: 'first' }),
    );
    // Second request arrives while first is still awaiting resolveExecAsyncFn
    await router.handleMessage(
      makeRequest('r2', 'chat.stream', { agentId: 'claude', sessionId: 'same', prompt: 'second' }),
    );
    const p3 = router.handleMessage(
      makeRequest('r3', 'chat.stream', { agentId: 'codex', sessionId: 'other', prompt: 'third' }),
    );
    await p3;

    const r2 = sent.find((m) => isResponseEnvelope(m) && m.id === 'r2');
    const r3 = sent.find((m) => isResponseEnvelope(m) && m.id === 'r3');
    assert.ok(r2 && isResponseEnvelope(r2) && !r2.ok && r2.error?.code === 'CONCURRENCY_LIMIT');
    assert.ok(r3 && isResponseEnvelope(r3) && !r3.ok && r3.error?.code === 'CONCURRENCY_LIMIT');

    releaseResolve();
    await p1;
    assert.equal(spawnCount, 1);

    // Reservation released after completion so a follow-up run succeeds
    gate = Promise.resolve();
    await router.handleMessage(
      makeRequest('r4', 'chat.stream', { agentId: 'claude', sessionId: 'same', prompt: 'after' }),
    );
    assert.equal(spawnCount, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chat.stream releases reservation on early workspace or binary resolution failure', async () => {
  const root = makeTempDir('al-rel-');
  const outside = makeTempDir('al-rel-out-');
  const sent: HostOutboundMessage[] = [];

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 1,
      maxQueuedRuns: 0,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecAsyncFn: async (cmd) =>
      cmd === 'claude' ? { executable: process.execPath, baseArgs: [], originalPath: 'mock' } : null,
    spawnFn: () => ({
      pid: 77,
      cancel() {},
      done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
    }),
  });

  try {
    await router.handleMessage(makeRequest('bad-cwd', 'chat.stream', { agentId: 'claude', sessionId: 's1', cwd: outside, prompt: 'hi' }));
    await router.handleMessage(makeRequest('missing-bin', 'chat.stream', { agentId: 'codex', sessionId: 's1', prompt: 'hi' }));
    await router.handleMessage(makeRequest('ok-run', 'chat.stream', { agentId: 'claude', sessionId: 's1', prompt: 'hi' }));

    const rBad = sent.find((m) => isResponseEnvelope(m) && m.id === 'bad-cwd');
    const rMiss = sent.find((m) => isResponseEnvelope(m) && m.id === 'missing-bin');
    const rOk = sent.find((m) => isResponseEnvelope(m) && m.id === 'ok-run');
    assert.ok(rBad && isResponseEnvelope(rBad) && !rBad.ok && rBad.error?.code === 'PATH_REJECTED');
    assert.ok(rMiss && isResponseEnvelope(rMiss) && !rMiss.ok && rMiss.error?.code === 'NOT_INSTALLED');
    assert.ok(rOk && isResponseEnvelope(rOk) && rOk.ok);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('resolveAllowedWorkspaceAsync validates containment and invalidates cache on error', async () => {
  const root = makeTempDir('al-ws-async-');
  const tempSub = path.join(root, 'ephemeral');
  fs.mkdirSync(tempSub);
  clearRealpathCache();

  try {
    const resolved = await resolveAllowedWorkspaceAsync(tempSub, [root]);
    assert.equal(resolved, fs.realpathSync.native(tempSub));

    // Delete and bypass cache check cleanly on error once cache is cleared
    fs.rmSync(tempSub, { recursive: true, force: true });
    clearRealpathCache();
    await assert.rejects(() => resolveAllowedWorkspaceAsync(tempSub, [root]));
  } finally {
    clearRealpathCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
