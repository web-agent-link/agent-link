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
  type SkillBundle,
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';
import { LockfileStore, deriveSessionKey, type LockedMcpRecord, type LockedSkillRecord } from '../src/security.js';
import { SkillManager } from '../src/skills.js';
import { McpManager } from '../src/mcp.js';
import { NativeHostRouter } from '../src/router.js';
import { SessionStore } from '../src/sessions.js';

const ORIGIN_A = 'o_1111111111111111';
const ORIGIN_B = 'o_2222222222222222';
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeSessionBundle(id: string): Promise<SkillBundle> {
  const engine = createTsCoreEngine();
  const files: SkillBundle['files'] = [
    {
      path: 'SKILL.md',
      contentBase64: b64(`---\nname: ${id}\ndescription: "test skill"\n---\n\n# ${id}\n`),
      mime: 'text/markdown',
    },
  ];
  return {
    id,
    version: '1.0.0',
    scope: 'session',
    files,
    wasmTools: [],
    sha256: await engine.computeBundleDigest(files),
  };
}

test('Origin A and Origin B using identical sessionId get isolated SessionStore records and resume IDs', async () => {
  const home = tempDir('al-iso-home-');
  const ws = tempDir('al-iso-ws-');
  const sent: HostOutboundMessage[] = [];
  const seenArgs: string[][] = [];

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 4,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(_id, msg) {
      sent.push(msg);
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock-claude' }),
    spawnFn(spec) {
      seenArgs.push(spec.args);
      const cliSession = seenArgs.length === 1 ? 'cli_origin_a' : seenArgs.length === 2 ? 'cli_origin_b' : undefined;
      if (cliSession) {
        setImmediate(() => {
          spec.onStdoutLine(JSON.stringify({ type: 'system', session_id: cliSession }));
        });
      }
      return {
        pid: seenArgs.length,
        cancel() {},
        done: new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, timedOut: false, cancelled: false }), 15)),
      };
    },
  });

  try {
    await router.handleMessage({
      ...makeRequest('a1', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'from A' }),
      originKey: ORIGIN_A,
    });
    await router.handleMessage({
      ...makeRequest('b1', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'from B' }),
      originKey: ORIGIN_B,
    });
    // Turn 2 on Origin A and Origin B must resume their OWN agentSessionId only
    await router.handleMessage({
      ...makeRequest('a2', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'A2' }),
      originKey: ORIGIN_A,
    });
    await router.handleMessage({
      ...makeRequest('b2', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'B2' }),
      originKey: ORIGIN_B,
    });

    assert.ok(seenArgs[2]?.includes('--resume') && seenArgs[2]?.includes('cli_origin_a'));
    assert.ok(seenArgs[3]?.includes('--resume') && seenArgs[3]?.includes('cli_origin_b'));

    await router.flush();
    const sessions = new SessionStore(home);
    assert.equal(sessions.get(deriveSessionKey(ORIGIN_A, 'shared'))?.agentSessionId, 'cli_origin_a');
    assert.equal(sessions.get(deriveSessionKey(ORIGIN_B, 'shared'))?.agentSessionId, 'cli_origin_b');

    // Outbound events must still expose clean caller sessionId
    for (const msg of sent) {
      if (isStreamEventEnvelope(msg) && (msg.event.type === 'run_started' || msg.event.type === 'session' || msg.event.type === 'done')) {
        assert.equal(msg.event.sessionId, 'shared');
      }
      if (isResponseEnvelope(msg) && msg.ok) {
        assert.equal((msg.data as { sessionId: string }).sessionId, 'shared');
      }
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('SkillManager accepts 84-char sessionKey and McpManager isolates clearSession/remove per sessionKey', async () => {
  const home = tempDir('al-key-home-');
  const ws = tempDir('al-key-ws-');
  const engine = createTsCoreEngine();
  const lockfile = new LockfileStore(home);
  const skills = new SkillManager({ engine, lockfile, agentlinkHome: home, allowedWorkspaces: [ws] });
  const mcp = new McpManager({
    engine,
    lockfile,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
  });

  try {
    const longSid = 's'.repeat(64);
    const keyA = deriveSessionKey(ORIGIN_A, longSid);
    const keyB = deriveSessionKey(ORIGIN_B, longSid);
    assert.equal(keyA.length, 84);

    const bundle = await makeSessionBundle('shared-skill');
    await skills.sync({ bundle, agentId: 'claude', sessionId: keyA });
    await skills.sync({ bundle, agentId: 'claude', sessionId: keyB });
    assert.equal(skills.list().length, 2);
    assert.ok(skills.getSessionSkillsDir(keyA));
    assert.ok(skills.getSessionSkillsDir(keyB));

    mcp.register({
      spec: { name: 'docs', transport: 'http', url: 'https://a.local/mcp', scope: 'session' },
      agentId: 'claude',
      sessionId: keyA,
    });
    mcp.register({
      spec: { name: 'docs', transport: 'http', url: 'https://b.local/mcp', scope: 'session' },
      agentId: 'claude',
      sessionId: keyB,
    });
    assert.equal(mcp.list().length, 2);

    // clearSession(keyA) must NOT wipe keyB's lock entry or specs
    mcp.clearSession(keyA);
    assert.equal(mcp.getSessionSpecs(keyA).length, 0);
    assert.equal(mcp.getSessionSpecs(keyB).length, 1);
    assert.equal(mcp.list().length, 1);
    assert.equal(mcp.list()[0]?.url, 'https://b.local/mcp');

    // remove scoped to keyB removes only keyB
    mcp.remove({ name: 'docs', scope: 'session', agentId: 'claude', sessionKey: keyB });
    assert.equal(mcp.getSessionSpecs(keyB).length, 0);
    assert.equal(mcp.list().length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('chat.stream writes 0600 ephemeral mcp.json without argv secrets, wires session skills, and cleans up', async () => {
  const home = tempDir('al-mcpfile-home-');
  const ws = tempDir('al-mcpfile-ws-');
  const secretToken = 'Bearer top-secret-token-xyz-123456';
  const capturedArgs: string[][] = [];
  const observedFiles: Array<{ path: string; content: string; mode: number }> = [];

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 5_000,
      customAgents: [],
    },
    send() {},
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock' }),
    spawnFn(spec) {
      capturedArgs.push(spec.args);
      const mcpIdx = spec.args.indexOf('--mcp-config');
      const copIdx = spec.args.indexOf('--additional-mcp-config');
      const rawRef = mcpIdx !== -1 ? spec.args[mcpIdx + 1] : copIdx !== -1 ? spec.args[copIdx + 1]?.slice(1) : undefined;
      if (rawRef) {
        observedFiles.push({
          path: rawRef,
          content: fs.readFileSync(rawRef, 'utf8'),
          mode: fs.statSync(rawRef).mode & 0o777,
        });
      }
      return {
        pid: 1,
        cancel() {},
        done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
      };
    },
  });

  try {
    const bundle = await makeSessionBundle('sess-helper');
    await router.handleMessage({
      ...makeRequest('sk1', 'skills.sync', { bundle, agentId: 'claude', sessionId: 's1' }),
      originKey: ORIGIN_A,
    });
    await router.handleMessage({
      ...makeRequest('m1', 'mcp.register', {
        spec: {
          name: 'staged',
          transport: 'http',
          url: 'https://staged.local/mcp',
          headers: { Authorization: secretToken },
          scope: 'session',
        },
        agentId: 'claude',
        sessionId: 's1',
      }),
      originKey: ORIGIN_A,
    });

    // Claude run merges staged session MCP + inlineMcpConfig into temp file
    await router.handleMessage({
      ...makeRequest('c1', 'chat.stream', {
        agentId: 'claude',
        sessionId: 's1',
        prompt: 'use mcp',
        claude: {
          inlineMcpConfig: {
            mcpServers: { inlineSrv: { type: 'http', url: 'https://inline.local/mcp' } },
          },
        },
      }),
      originKey: ORIGIN_A,
    });

    const claudeFile = observedFiles[0];
    assert.ok(claudeFile && claudeFile.path.endsWith('mcp.json'));
    assert.equal(capturedArgs[0]?.includes(secretToken), false, 'argv must never contain raw secret');
    assert.equal(capturedArgs[0]?.join(' ').includes('inline.local'), false, 'inlineMcpConfig must not appear in argv');
    assert.ok(capturedArgs[0]?.includes('--add-dir'), 'staged session skills dir should be wired via --add-dir');
    const parsedClaude = JSON.parse(claudeFile.content) as { mcpServers: Record<string, unknown> };
    assert.ok(parsedClaude.mcpServers.staged);
    assert.ok(parsedClaude.mcpServers.inlineSrv);
    if (process.platform !== 'win32') {
      assert.equal(claudeFile.mode, 0o600);
    }
    assert.equal(fs.existsSync(claudeFile.path), false, 'ephemeral mcp.json must be deleted after run');

    // Copilot run passes @<filePath>
    await router.handleMessage({
      ...makeRequest('c2', 'chat.stream', { agentId: 'copilot', sessionId: 's1', prompt: 'use mcp' }),
      originKey: ORIGIN_A,
    });
    const copFile = observedFiles[1];
    assert.ok(copFile);
    const copIdx = capturedArgs[1]!.indexOf('--additional-mcp-config');
    assert.ok(copIdx !== -1 && capturedArgs[1]![copIdx + 1]?.startsWith('@'));
    assert.equal(capturedArgs[1]!.join(' ').includes(secretToken), false);
    assert.equal(fs.existsSync(copFile.path), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('origin.revoke cancels Origin A active run and purges its ephemeral MCP/skills without affecting Origin B', async () => {
  const home = tempDir('al-rev-home-');
  const ws = tempDir('al-rev-ws-');
  const sent: HostOutboundMessage[] = [];
  const cancelled: string[] = [];
  const resolvers = new Map<string, (v: { exitCode: number; timedOut: boolean; cancelled: boolean }) => void>();
  const started: string[] = [];
  let resolveBothStarted!: () => void;
  const bothStarted = new Promise<void>((resolve) => {
    resolveBothStarted = resolve;
  });

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 4,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send(id, msg) {
      sent.push(msg);
      if (isStreamEventEnvelope(msg) && msg.event.type === 'run_started') {
        started.push(id);
        if (started.length === 2) resolveBothStarted();
      }
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock' }),
    spawnFn(spec) {
      const label = spec.args.at(-1) ?? 'unknown';
      return {
        pid: label === 'runA' ? 10 : 20,
        cancel() {
          cancelled.push(label);
          resolvers.get(label)?.({ exitCode: 1, timedOut: false, cancelled: true });
        },
        done: new Promise((resolve) => {
          resolvers.set(label, resolve);
        }),
      };
    },
  });

  try {
    const bundle = await makeSessionBundle('rev-skill');
    await router.handleMessage({ ...makeRequest('sa', 'skills.sync', { bundle, agentId: 'claude', sessionId: 'shared' }), originKey: ORIGIN_A });
    await router.handleMessage({ ...makeRequest('sb', 'skills.sync', { bundle, agentId: 'claude', sessionId: 'shared' }), originKey: ORIGIN_B });
    await router.handleMessage({
      ...makeRequest('ma', 'mcp.register', { spec: { name: 'srv', transport: 'http', url: 'https://a.local/mcp', scope: 'session' }, agentId: 'claude', sessionId: 'shared' }),
      originKey: ORIGIN_A,
    });
    await router.handleMessage({
      ...makeRequest('mb', 'mcp.register', { spec: { name: 'srv', transport: 'http', url: 'https://b.local/mcp', scope: 'session' }, agentId: 'claude', sessionId: 'shared' }),
      originKey: ORIGIN_B,
    });

    // Listing is partitioned per originKey and hides internal sessionKey
    await router.handleMessage({ ...makeRequest('la', 'skills.list'), originKey: ORIGIN_A });
    await router.handleMessage({ ...makeRequest('lma', 'mcp.list'), originKey: ORIGIN_A });
    const listSkillsA = sent.find((m) => isResponseEnvelope(m) && m.id === 'la');
    const listMcpA = sent.find((m) => isResponseEnvelope(m) && m.id === 'lma');
    assert.ok(listSkillsA && isResponseEnvelope(listSkillsA));
    assert.equal((listSkillsA.data as { skills: LockedSkillRecord[] }).skills.length, 1);
    assert.equal((listSkillsA.data as { skills: LockedSkillRecord[] }).skills[0]?.sessionId, 'shared');
    assert.ok(listMcpA && isResponseEnvelope(listMcpA));
    assert.equal((listMcpA.data as { servers: LockedMcpRecord[] }).servers.length, 1);
    assert.equal((listMcpA.data as { servers: LockedMcpRecord[] }).servers[0]?.sessionKey, undefined);

    const pA = router.handleMessage({
      ...makeRequest('reqA', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'runA' }),
      originKey: ORIGIN_A,
    });
    const pB = router.handleMessage({
      ...makeRequest('reqB', 'chat.stream', { agentId: 'claude', sessionId: 'shared', prompt: 'runB' }),
      originKey: ORIGIN_B,
    });
    await bothStarted;

    // Revoke Origin A -> cancels runA, purges A's skills/MCPs, leaves runB + B's skills/MCPs untouched
    await router.handleMessage(makeRequest('revA', 'origin.revoke', { originKey: ORIGIN_A }));
    await pA;

    assert.deepEqual(cancelled, ['runA']);
    const revResp = sent.find((m) => isResponseEnvelope(m) && m.id === 'revA');
    assert.ok(revResp && isResponseEnvelope(revResp) && revResp.ok);
    assert.equal((revResp.data as { cancelledRuns: number }).cancelledRuns, 1);

    // Finish runB normally
    resolvers.get('runB')?.({ exitCode: 0, timedOut: false, cancelled: false });
    await pB;

    const doneB = sent.find((m) => isResponseEnvelope(m) && m.id === 'reqB');
    assert.ok(doneB && isResponseEnvelope(doneB) && doneB.ok && (doneB.data as { exitCode: number }).exitCode === 0);

    await router.handleMessage({ ...makeRequest('la2', 'skills.list'), originKey: ORIGIN_A });
    await router.handleMessage({ ...makeRequest('lb2', 'skills.list'), originKey: ORIGIN_B });
    await router.handleMessage({ ...makeRequest('mb2', 'mcp.list'), originKey: ORIGIN_B });
    assert.equal(((sent.find((m) => isResponseEnvelope(m) && m.id === 'la2') as { data: { skills: unknown[] } }).data.skills).length, 0);
    assert.equal(((sent.find((m) => isResponseEnvelope(m) && m.id === 'lb2') as { data: { skills: unknown[] } }).data.skills).length, 1);
    assert.equal(((sent.find((m) => isResponseEnvelope(m) && m.id === 'mb2') as { data: { servers: unknown[] } }).data.servers).length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
