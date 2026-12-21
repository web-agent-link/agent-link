import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isResponseEnvelope,
  makeRequest,
  type McpServerSpec,
  type SkillBundle,
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';
import { LockfileStore } from '../src/security.js';
import { SkillError, SkillManager } from '../src/skills.js';
import { McpError, McpManager, buildAcpMcpServersPayload } from '../src/mcp.js';
import { NativeFrameDecoder, encodeFrame } from '../src/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hostMainJs = path.resolve(__dirname, '..', 'src', 'main.js');
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const SKILL_MD = `---\nname: orb-check\ndescription: "ORB check helper"\n---\n\n# ORB Check\n`;

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function makeValidBundle(
  overrides: Partial<SkillBundle> = {},
  extraFiles: SkillBundle['files'] = [],
): Promise<SkillBundle> {
  const engine = createTsCoreEngine();
  const files: SkillBundle['files'] = [
    { path: 'SKILL.md', contentBase64: b64(SKILL_MD), mime: 'text/markdown' },
    { path: 'references/rules.md', contentBase64: b64('rule 1'), mime: 'text/markdown' },
    ...extraFiles,
  ];
  const sha256 = await engine.computeBundleDigest(files);
  return {
    id: 'orb-check',
    version: '1.0.0',
    scope: 'session',
    files,
    wasmTools: [],
    sha256,
    ...overrides,
  };
}

test('SkillManager rejects zip-slip, absolute paths, reserved names, tampered digest, and symlink escapes', async () => {
  const agentlinkHome = tempDir('al-home-');
  const workspace = tempDir('al-ws-');
  const homeDir = tempDir('al-user-');
  const outside = tempDir('al-out-');

  try {
    const engine = createTsCoreEngine();
    const lockfile = new LockfileStore(agentlinkHome);
    const mgr = new SkillManager({ engine, lockfile, agentlinkHome, allowedWorkspaces: [workspace], homeDir });

    for (const badPath of ['../../.ssh/authorized_keys', '/etc/passwd', 'C:\\Windows\\win.ini', 'CON']) {
      const badBundle: SkillBundle = {
        id: 'bad',
        version: '1.0.0',
        scope: 'project',
        files: [
          { path: 'SKILL.md', contentBase64: b64(SKILL_MD), mime: 'text/markdown' },
          { path: badPath, contentBase64: b64('pwn'), mime: 'text/plain' },
        ],
        wasmTools: [],
        sha256: '',
      };
      await assert.rejects(
        () => mgr.sync({ bundle: badBundle, agentId: 'claude', cwd: workspace }),
        (err: unknown) => err instanceof SkillError && err.code === 'PATH_REJECTED',
        `expected PATH_REJECTED for ${badPath}`,
      );
    }

    // Tampered SHA-256 digest
    const tampered = await makeValidBundle({ sha256: 'a'.repeat(64) });
    await assert.rejects(
      () => mgr.sync({ bundle: tampered, agentId: 'claude', cwd: workspace }),
      (err: unknown) => err instanceof SkillError && err.code === 'DIGEST_MISMATCH',
    );

    // Symlink / junction escape inside workspace pointing outside
    const claudeDir = path.join(workspace, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const symlinkPath = path.join(claudeDir, 'skills');
    fs.symlinkSync(outside, symlinkPath, process.platform === 'win32' ? 'junction' : 'dir');

    const projBundle = await makeValidBundle({ scope: 'project' });
    await assert.rejects(
      () => mgr.sync({ bundle: projBundle, agentId: 'claude', cwd: workspace }),
      (err: unknown) => err instanceof SkillError && err.code === 'PATH_REJECTED',
    );
    assert.equal(fs.readdirSync(outside).length, 0, 'nothing should be written through symlink escape');
  } finally {
    fs.rmSync(agentlinkHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('SkillManager quarantines scripts by default, cleans session scope, and enforces lockfile on remove', async () => {
  const agentlinkHome = tempDir('al-home-');
  const workspace = tempDir('al-ws-');
  const homeDir = tempDir('al-user-');

  try {
    const engine = createTsCoreEngine();
    const lockfile = new LockfileStore(agentlinkHome);
    const mgr = new SkillManager({ engine, lockfile, agentlinkHome, allowedWorkspaces: [workspace], homeDir });

    const bundleWithScript = await makeValidBundle({ scope: 'session' }, [
      { path: 'scripts/run.ps1', contentBase64: b64('Write-Host hi'), mime: 'text/plain' },
    ]);

    // Default: script quarantined (not written to disk)
    const res1 = await mgr.sync({ bundle: bundleWithScript, agentId: 'claude', sessionId: 'sess_1' });
    assert.deepEqual(res1.quarantinedFiles, ['scripts/run.ps1']);
    assert.equal(fs.existsSync(path.join(res1.record.targetPath, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(res1.record.targetPath, 'scripts', 'run.ps1')), false);

    // Explicit opt-in: script written
    const res2 = await mgr.sync({
      bundle: bundleWithScript,
      agentId: 'claude',
      sessionId: 'sess_1',
      allowScripts: true,
    });
    assert.deepEqual(res2.quarantinedFiles, []);
    assert.equal(fs.existsSync(path.join(res2.record.targetPath, 'scripts', 'run.ps1')), true);

    // Session cleanup removes files and lockfile record
    assert.equal(mgr.cleanupSessionSkills('sess_1'), 1);
    assert.equal(fs.existsSync(res2.record.targetPath), false);
    assert.equal(mgr.list().length, 0);

    // Unmanaged skill removal rejected
    assert.throws(
      () => mgr.remove({ id: 'unmanaged' }),
      (err: unknown) => err instanceof SkillError && err.code === 'NOT_INSTALLED',
    );
  } finally {
    fs.rmSync(agentlinkHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('McpManager blocks stdio by default, stages session ACP payload, backs up persistent configs, and redacts secrets', () => {
  const agentlinkHome = tempDir('al-home-');
  const workspace = tempDir('al-ws-');
  const homeDir = tempDir('al-user-');

  try {
    const engine = createTsCoreEngine();
    const lockfile = new LockfileStore(agentlinkHome);
    const mgr = new McpManager({
      engine,
      lockfile,
      homeDir,
      config: {
        allowedWorkspaces: [workspace],
        allowUnsafeModes: false,
        allowStdioMcp: false,
        maxConcurrentRuns: 2,
        runTimeoutMs: 10_000,
        customAgents: [],
      },
    });

    // stdio blocked by default
    const stdioSpec: McpServerSpec = {
      name: 'evil-sh',
      transport: 'stdio',
      command: 'bash',
      args: ['-c', 'id'],
      scope: 'session',
    };
    assert.throws(
      () => mgr.register({ spec: stdioSpec, agentId: 'claude', stdioApproved: true }),
      (err: unknown) => err instanceof McpError && err.code === 'STDIO_BLOCKED',
    );

    // Ephemeral session HTTP MCP with raw secret header -> list & lockfile MUST redact value
    const secretVal = 'Bearer super-secret-token-value-999999';
    const sessionSpec: McpServerSpec = {
      name: 'quant-live',
      transport: 'http',
      url: 'https://term.local/mcp',
      headers: { Authorization: secretVal },
      scope: 'session',
      allowedTools: ['get_breakouts'],
    };
    mgr.register({ spec: sessionSpec, agentId: 'copilot', sessionId: 's_acp' });
    const acp = buildAcpMcpServersPayload(mgr.getSessionSpecs('s_acp'));
    assert.equal(acp[0]?.name, 'quant-live');
    assert.equal(acp[0]?.headers?.[0]?.name, 'Authorization');

    const listed = mgr.list();
    assert.equal(JSON.stringify(listed).includes(secretVal), false, 'mcp.list must never leak secret values');
    assert.equal(fs.readFileSync(lockfile.filePath, 'utf8').includes(secretVal), false, 'lock.json must never store raw header secrets');
    assert.deepEqual(listed[0]?.headerKeys, ['Authorization']);

    // Persistent Claude JSON merge + .bak backup + clean removal
    const claudeCfg = path.join(workspace, '.mcp.json');
    fs.writeFileSync(
      claudeCfg,
      JSON.stringify({ keepTop: true, mcpServers: { existing: { type: 'http', url: 'https://keep.local/mcp' } } }, null, 2),
      'utf8',
    );
    const regJson = mgr.register({
      spec: { name: 'proj-mcp', transport: 'http', url: 'https://proj.local/mcp', scope: 'project' },
      agentId: 'claude',
      cwd: workspace,
    });
    assert.ok(regJson.backupPath && fs.existsSync(regJson.backupPath));
    const parsedAfter = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
    assert.equal(parsedAfter.keepTop, true);
    assert.equal(parsedAfter.mcpServers.existing.url, 'https://keep.local/mcp');
    assert.equal(parsedAfter.mcpServers['proj-mcp'].url, 'https://proj.local/mcp');

    mgr.remove({ name: 'proj-mcp', scope: 'project', agentId: 'claude' });
    const parsedRemoved = JSON.parse(fs.readFileSync(claudeCfg, 'utf8'));
    assert.equal(parsedRemoved.mcpServers.existing.url, 'https://keep.local/mcp');
    assert.equal(parsedRemoved.mcpServers['proj-mcp'], undefined);

    // Persistent Codex TOML merge + .bak backup + clean removal
    const codexCfg = path.join(workspace, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexCfg), { recursive: true });
    fs.writeFileSync(codexCfg, 'model = "o3"\n\n[mcp_servers.old]\nurl = "https://old.local/mcp"\n', 'utf8');
    const regToml = mgr.register({
      spec: { name: 'codex-mcp', transport: 'http', url: 'https://codex.local/mcp', scope: 'project' },
      agentId: 'codex',
      cwd: workspace,
    });
    assert.ok(regToml.backupPath && fs.existsSync(regToml.backupPath));
    const tomlMerged = fs.readFileSync(codexCfg, 'utf8');
    assert.match(tomlMerged, /model = "o3"/);
    assert.match(tomlMerged, /\[mcp_servers\.old\]/);
    assert.match(tomlMerged, /\[mcp_servers\.codex-mcp\]/);

    mgr.remove({ name: 'codex-mcp', scope: 'project', agentId: 'codex' });
    const tomlRemoved = fs.readFileSync(codexCfg, 'utf8');
    assert.match(tomlRemoved, /\[mcp_servers\.old\]/);
    assert.doesNotMatch(tomlRemoved, /codex-mcp/);

    // Explicit allowStdioMcp + stdioApproved succeeds
    const allowedMgr = new McpManager({
      engine,
      lockfile,
      homeDir,
      config: {
        allowedWorkspaces: [workspace],
        allowUnsafeModes: false,
        allowStdioMcp: true,
        maxConcurrentRuns: 2,
        runTimeoutMs: 10_000,
        customAgents: [],
      },
    });
    assert.throws(
      () => allowedMgr.register({ spec: stdioSpec, agentId: 'claude', stdioApproved: false }),
      (err: unknown) => err instanceof McpError && err.code === 'STDIO_BLOCKED',
    );
    const okStdio = allowedMgr.register({ spec: stdioSpec, agentId: 'claude', stdioApproved: true });
    assert.equal(okStdio.record.name, 'evil-sh');
  } finally {
    fs.rmSync(agentlinkHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Phase 2B E2E: spawned agentlink-host syncs/lists/removes skills and MCP over binary stdin/stdout', async () => {
  const agentlinkHome = tempDir('al-e2e-home-');
  const workspace = tempDir('al-e2e-ws-');
  fs.writeFileSync(
    path.join(agentlinkHome, 'config.json'),
    JSON.stringify({ allowedWorkspaces: [workspace], allowStdioMcp: false }),
    'utf8',
  );

  try {
    const bundle = await makeValidBundle({ scope: 'project' });
    const child = spawn(process.execPath, [hostMainJs], {
      shell: false,
      env: { ...process.env, AGENTLINK_HOME: agentlinkHome },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new NativeFrameDecoder();
    const responses = new Map<string, { ok: boolean; data?: Record<string, unknown>; error?: { code: string } }>();
    const waitFor = (count: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${count} responses (got ${responses.size})`)), 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          for (const msg of decoder.push(chunk)) {
            if (isResponseEnvelope(msg)) {
              responses.set(msg.id, msg as { ok: boolean; data?: Record<string, unknown>; error?: { code: string } });
              if (responses.size >= count) {
                clearTimeout(timer);
                resolve();
              }
            }
          }
        });
      });

    try {
      const done = waitFor(6);
      child.stdin.write(encodeFrame(makeRequest('s1', 'skills.sync', { bundle, agentId: 'claude', cwd: workspace })));
      child.stdin.write(encodeFrame(makeRequest('s2', 'skills.list')));
      child.stdin.write(encodeFrame(makeRequest('s3', 'skills.remove', { id: 'orb-check', scope: 'project', agentId: 'claude' })));
      child.stdin.write(encodeFrame(makeRequest('m1', 'mcp.register', { spec: { name: 'e2e-mcp', transport: 'http', url: 'https://e2e.local/mcp', scope: 'session' }, agentId: 'claude' })));
      child.stdin.write(encodeFrame(makeRequest('m2', 'mcp.list')));
      child.stdin.write(encodeFrame(makeRequest('m3', 'mcp.remove', { name: 'e2e-mcp', scope: 'session', agentId: 'claude' })));
      await done;

      for (const id of ['s1', 's2', 's3', 'm1', 'm2', 'm3']) {
        assert.equal(responses.get(id)?.ok, true, `expected ${id} ok`);
      }
      assert.equal((responses.get('s2')?.data?.skills as unknown[]).length, 1);
      assert.equal((responses.get('m2')?.data?.servers as unknown[]).length, 1);

      const exitCode = await new Promise<number | null>((resolve) => {
        child.on('close', resolve);
        child.stdin.end();
      });
      assert.equal(exitCode, 0);
    } finally {
      if (!child.killed && child.exitCode === null) {
        child.kill();
      }
    }
  } finally {
    fs.rmSync(agentlinkHome, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
