import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeRequest,
  isResponseEnvelope,
  isStreamEventEnvelope,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';
import { NativeHostRouter } from '../src/router.js';
import { resolveAllowedWorkspace } from '../src/security.js';
import { createBuiltinAdapters, createCustomAdapters } from '../src/runtime/adapters.js';
import { unwrapWindowsShim } from '../src/runtime/resolve-bin.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolveAllowedWorkspace allows root/subpaths and rejects escapes', () => {
  const root = makeTempDir('agentlink-root-');
  const sub = path.join(root, 'proj');
  const outside = makeTempDir('agentlink-outside-');
  fs.mkdirSync(sub);

  try {
    assert.equal(resolveAllowedWorkspace(undefined, [root]), fs.realpathSync.native(root));
    assert.equal(resolveAllowedWorkspace(sub, [root]), fs.realpathSync.native(sub));
    assert.throws(() => resolveAllowedWorkspace(outside, [root]), /outside allowlisted/);
    assert.throws(() => resolveAllowedWorkspace(path.join(root, '..', path.basename(outside)), [root]), /outside allowlisted/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('unwrapWindowsShim resolves npm .ps1 shim directly to node + entry.js', () => {
  const dir = makeTempDir('agentlink-shim-');
  const entry = path.join(dir, 'node_modules', '@example', 'cli', 'dist', 'index.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, 'console.log("ok")', 'utf8');
  const ps1 = path.join(dir, 'demo.ps1');
  fs.writeFileSync(ps1, '& "node$exe" "$basedir/node_modules/@example/cli/dist/index.js" $args\n', 'utf8');

  try {
    const resolved = unwrapWindowsShim(ps1);
    assert.equal(resolved.baseArgs[0], entry);
    assert.equal(resolved.originalPath, ps1);
    assert.match(path.basename(resolved.executable).toLowerCase(), /^node/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('builtin and custom adapter command builders avoid shell flags and respect safe defaults', () => {
  const builtins = createBuiltinAdapters();
  const byId = new Map(builtins.map((a) => [a.id, a]));
  const fakeExec = { executable: '/bin/agent', baseArgs: [], originalPath: '/bin/agent' };

  const claudeCmd = byId.get('claude')!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    prompt: 'hello; rm -rf /',
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.ok(claudeCmd.args.includes('-p'));
  assert.ok(claudeCmd.args.includes('plan'));
  assert.ok(!claudeCmd.args.includes('--dangerously-skip-permissions'));
  assert.equal(claudeCmd.args.at(-1), 'hello; rm -rf /');

  const codexCmd = byId.get('codex')!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    agentSessionId: 'th_123',
    prompt: 'follow up',
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.deepEqual(codexCmd.args.slice(0, 3), ['exec', 'resume', 'th_123']);
  assert.ok(!codexCmd.args.includes('--dangerously-bypass-approvals-and-sandbox'));

  const copilotCmd = byId.get('copilot')!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    agentSessionId: 'cp_9',
    prompt: 'hi',
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.ok(copilotCmd.args.includes('--resume=cp_9'));
  assert.ok(!copilotCmd.args.includes('--allow-all'));

  const geminiCmd = byId.get('gemini')!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    prompt: 'summarize',
    cwd: '/ws',
    model: 'gemini-2.5-pro',
    permissionMode: 'read-only',
  });
  assert.deepEqual(geminiCmd.args, ['-p', 'summarize', '-s', '-m', 'gemini-2.5-pro']);

  const opencodeCmd = byId.get('opencode')!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    agentSessionId: 'oc_7',
    prompt: 'refactor',
    cwd: '/ws',
    model: 'anthropic/claude-sonnet',
    permissionMode: 'default',
  });
  assert.deepEqual(opencodeCmd.args, ['run', '--model', 'anthropic/claude-sonnet', '--session', 'oc_7', 'refactor']);

  const custom = createCustomAdapters([
    { id: 'mycli', label: 'My CLI', command: 'mycli', argsTemplate: ['--cwd', '{cwd}', '{prompt}'] },
  ]);
  const customCmd = custom[0]!.buildCommand(fakeExec, {
    runId: 'r1',
    sessionId: 's1',
    prompt: 'test',
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.deepEqual(customCmd.args, ['--cwd', '/ws', 'test']);
});

test('router handles ping, health, Phase 2 stub, workspace escape rejection, and streaming mock run', async () => {
  const root = makeTempDir('agentlink-router-');
  const outside = makeTempDir('agentlink-router-out-');
  const sent: HostOutboundMessage[] = [];

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecFn(cmd) {
      return cmd === 'claude'
        ? { executable: process.execPath, baseArgs: [], originalPath: 'mock-claude' }
        : null;
    },
    spawnFn(spec) {
      setImmediate(() => {
        spec.onStdoutLine(JSON.stringify({ type: 'stream_event', session_id: 'cli_s1', event: { delta: { type: 'text_delta', text: 'Hello ' } } }));
        spec.onStdoutLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }));
        spec.onStdoutLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'world!' } } }));
      });
      return {
        pid: 12345,
        cancel() {},
        done: new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, timedOut: false, cancelled: false }), 20)),
      };
    },
  });

  try {
    await router.handleMessage(makeRequest('q1', 'ping'));
    await router.handleMessage(makeRequest('q2', 'health'));
    await router.handleMessage(makeRequest('q3', 'skills.sync'));
    await router.handleMessage(makeRequest('q4', 'chat.stream', { agentId: 'claude', prompt: 'hi', cwd: outside }));
    await router.handleMessage(makeRequest('q5', 'chat.stream', { agentId: 'claude', prompt: 'say hello' }));

    const r1 = sent.find((m) => isResponseEnvelope(m) && m.id === 'q1');
    assert.ok(r1 && isResponseEnvelope(r1) && r1.ok === true);

    const r2 = sent.find((m) => isResponseEnvelope(m) && m.id === 'q2');
    assert.ok(r2 && isResponseEnvelope(r2) && r2.ok === true);

    const r3 = sent.find((m) => isResponseEnvelope(m) && m.id === 'q3');
    assert.ok(r3 && isResponseEnvelope(r3) && !r3.ok && r3.error?.code === 'INVALID_REQUEST');

    const r4 = sent.find((m) => isResponseEnvelope(m) && m.id === 'q4');
    assert.ok(r4 && isResponseEnvelope(r4) && !r4.ok && r4.error?.code === 'PATH_REJECTED');

    const streamEvents = sent.filter((m) => isStreamEventEnvelope(m) && m.id === 'q5');
    assert.ok(streamEvents.some((m) => isStreamEventEnvelope(m) && m.event.type === 'run_started'));
    assert.ok(streamEvents.some((m) => isStreamEventEnvelope(m) && m.event.type === 'session' && m.event.agentSessionId === 'cli_s1'));
    assert.ok(streamEvents.some((m) => isStreamEventEnvelope(m) && m.event.type === 'tool_use' && m.event.name === 'Read'));
    const deltas = streamEvents
      .filter((m) => isStreamEventEnvelope(m) && m.event.type === 'delta')
      .map((m) => (isStreamEventEnvelope(m) && m.event.type === 'delta' ? m.event.text : ''))
      .join('');
    assert.equal(deltas, 'Hello world!');
    assert.ok(streamEvents.some((m) => isStreamEventEnvelope(m) && m.event.type === 'done' && m.event.exitCode === 0));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('router cancels an in-flight mock process cleanly', async () => {
  const root = makeTempDir('agentlink-cancel-');
  const sent: HostOutboundMessage[] = [];
  let cancelCalled = false;
  let resolveDone!: (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => void;
  let resolveStarted!: (runId: string) => void;
  const startedPromise = new Promise<string>((resolve) => {
    resolveStarted = resolve;
  });

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
      if (isStreamEventEnvelope(msg) && msg.event.type === 'run_started') {
        resolveStarted(msg.event.runId);
      }
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock' }),
    spawnFn: () => ({
      pid: 99999,
      cancel() {
        cancelCalled = true;
        resolveDone({ exitCode: 1, timedOut: false, cancelled: true });
      },
      done: new Promise((resolve) => {
        resolveDone = resolve;
      }),
    }),
  });

  try {
    const runPromise = router.handleMessage(makeRequest('c1', 'chat.stream', { agentId: 'claude', sessionId: 's_lock', prompt: 'long' }));

    // Second concurrent run on the same session must be rejected immediately by the per-session lock
    await router.handleMessage(makeRequest('c_dup', 'chat.stream', { agentId: 'claude', sessionId: 's_lock', prompt: 'overlap' }));
    const dupResp = sent.find((m) => isResponseEnvelope(m) && m.id === 'c_dup');
    assert.ok(dupResp && isResponseEnvelope(dupResp) && !dupResp.ok && dupResp.error?.code === 'CONCURRENCY_LIMIT');

    const runId = await startedPromise;
    await router.handleMessage(makeRequest('c2', 'run.cancel', { runId }));
    await runPromise;

    assert.equal(cancelCalled, true);
    assert.ok(sent.some((m) => isStreamEventEnvelope(m) && m.event.type === 'error' && m.event.code === 'USER_CANCELLED'));
    assert.equal(router.activeRunCount, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('router resolves adapter.command instead of adapter.id for cursor, kiro, and custom agents', async () => {
  const root = makeTempDir('agentlink-cmd-');
  const sent: HostOutboundMessage[] = [];
  const lookedUpCommands: string[] = [];

  const router = new NativeHostRouter({
    agentlinkHome: path.join(root, '.agentlink-test'),
    config: {
      allowedWorkspaces: [root],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 10_000,
      customAgents: [
        { id: 'my-agent', label: 'My Agent', command: 'my-agent-bin', argsTemplate: ['{prompt}'] },
      ],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecFn(cmd) {
      lookedUpCommands.push(cmd);
      if (cmd === 'cursor-agent' || cmd === 'kiro-cli' || cmd === 'my-agent-bin') {
        return { executable: process.execPath, baseArgs: [], originalPath: `/bin/${cmd}` };
      }
      return null;
    },
    spawnFn: () => ({
      pid: 4242,
      cancel() {},
      done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
    }),
  });

  try {
    await router.handleMessage(makeRequest('rc1', 'chat.stream', { agentId: 'cursor', prompt: 'hi' }));
    await router.handleMessage(makeRequest('rc2', 'chat.stream', { agentId: 'kiro', prompt: 'hi' }));
    await router.handleMessage(makeRequest('rc3', 'chat.stream', { agentId: 'my-agent', prompt: 'hi' }));

    assert.deepEqual(lookedUpCommands, ['cursor-agent', 'kiro-cli', 'my-agent-bin']);
    for (const reqId of ['rc1', 'rc2', 'rc3']) {
      const resp = sent.find((m) => isResponseEnvelope(m) && m.id === reqId);
      assert.ok(resp && isResponseEnvelope(resp) && resp.ok === true, `expected ${reqId} to succeed`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
