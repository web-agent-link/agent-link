import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeRequest, type HostOutboundMessage } from '@web-agent-link/protocol';
import { LockfileStore } from '../src/security.js';
import { NativeHostRouter } from '../src/router.js';
import { SessionStore, sweepStaleSessionDirs } from '../src/sessions.js';
import { RotatingLogger, redactLogText } from '../src/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hostMainJs = path.resolve(__dirname, '..', 'src', 'main.js');

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SessionStore persists resume IDs across router restarts without raw transcripts', async () => {
  const home = tempDir('al-sess-home-');
  const ws = tempDir('al-sess-ws-');

  try {
    const config = {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 2,
      runTimeoutMs: 10_000,
      customAgents: [],
    };
    const seenArgs: string[][] = [];

    // First host instance captures agentSessionId
    const router1 = new NativeHostRouter({
      agentlinkHome: home,
      config,
      send: (_id: string, _m: HostOutboundMessage) => {},
      resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock-claude' }),
      spawnFn(spec) {
        seenArgs.push(spec.args);
        setImmediate(() => {
          spec.onStdoutLine(JSON.stringify({ type: 'system', session_id: 'cli_resume_777' }));
        });
        return {
          pid: 1,
          cancel() {},
          done: new Promise((resolve) => setTimeout(() => resolve({ exitCode: 0, timedOut: false, cancelled: false }), 15)),
        };
      },
    });
    await router1.handleMessage(
      makeRequest('t1', 'chat.stream', {
        agentId: 'claude',
        sessionId: 'bridge_s1',
        prompt: 'VERY_SECRET_PROMPT_TEXT',
        skillIds: ['orb-check'],
        mcpNames: ['quant-ro'],
      }),
    );
    await router1.flush();

    // Second brand-new host instance simulates restart -> MUST resume cli_resume_777
    const router2 = new NativeHostRouter({
      agentlinkHome: home,
      config,
      send: (_id: string, _m: HostOutboundMessage) => {},
      resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'mock-claude' }),
      spawnFn(spec) {
        seenArgs.push(spec.args);
        return {
          pid: 2,
          cancel() {},
          done: Promise.resolve({ exitCode: 0, timedOut: false, cancelled: false }),
        };
      },
    });
    await router2.handleMessage(
      makeRequest('t2', 'chat.stream', {
        agentId: 'claude',
        sessionId: 'bridge_s1',
        prompt: 'follow up',
      }),
    );

    assert.ok(seenArgs[1]?.includes('--resume') && seenArgs[1]?.includes('cli_resume_777'));
    const rawFile = fs.readFileSync(new SessionStore(home).filePath, 'utf8');
    assert.equal(rawFile.includes('VERY_SECRET_PROMPT_TEXT'), false, 'sessions.json must not persist raw prompts');
    const saved = new SessionStore(home).get('bridge_s1');
    assert.deepEqual(saved?.skillIds, ['orb-check']);
    assert.deepEqual(saved?.mcpNames, ['quant-ro']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('sweepStaleSessionDirs removes expired session dirs and prunes lockfile while keeping fresh ones', () => {
  const home = tempDir('al-sweep-');
  try {
    const oldDir = path.join(home, 'sessions', 'old_sess', 'skills', 'a');
    const newDir = path.join(home, 'sessions', 'new_sess', 'skills', 'b');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.mkdirSync(newDir, { recursive: true });

    const now = Date.now();
    const twoDaysAgo = (now - 48 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(path.join(home, 'sessions', 'old_sess'), twoDaysAgo, twoDaysAgo);

    const lock = new LockfileStore(home);
    lock.write({
      version: 1,
      skills: [
        { id: 'a', version: '1', scope: 'session', agentId: 'claude', targetPath: oldDir, sha256: '0'.repeat(64), sessionId: 'old_sess', quarantinedFiles: [], installedAt: '' },
        { id: 'b', version: '1', scope: 'session', agentId: 'claude', targetPath: newDir, sha256: '0'.repeat(64), sessionId: 'new_sess', quarantinedFiles: [], installedAt: '' },
      ],
      mcp: [],
    });

    const result = sweepStaleSessionDirs(home, 24 * 60 * 60 * 1000, now);
    assert.deepEqual(result.removedDirs, ['old_sess']);
    assert.equal(result.prunedLockEntries, 1);
    assert.equal(fs.existsSync(path.join(home, 'sessions', 'old_sess')), false);
    assert.equal(fs.existsSync(path.join(home, 'sessions', 'new_sess')), true);
    assert.equal(lock.read().skills.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RotatingLogger redacts secrets and rotates files at maxBytes', async () => {
  const dir = tempDir('al-log-');
  try {
    const raw =
      'Auth Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc sk-1234567890abcdefghijklmnop ghp_' +
      'z'.repeat(30) +
      ' AKIAIOSFODNN7EXAMPLE';
    const redacted = redactLogText(raw);
    assert.equal(redacted.includes('eyJhbGciOi'), false);
    assert.equal(redacted.includes('sk-1234567890'), false);
    assert.equal(redacted.includes('ghp_zzzz'), false);
    assert.equal(redacted.includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.match(redacted, /Bearer \[REDACTED\]/);
    assert.equal(redactLogText('Bearer ${env:MY_TOKEN}'), 'Bearer ${env:MY_TOKEN}');

    const logFile = path.join(dir, 'host.log');
    const logger = new RotatingLogger({ logFile, maxBytes: 180, maxFiles: 3, mirrorToStderr: false });
    for (let i = 0; i < 8; i++) {
      logger.info(`entry ${i}: Bearer secret-token-value-1234567890 ${'x'.repeat(40)}`);
    }
    await logger.flush();
    assert.equal(fs.existsSync(logFile), true);
    assert.equal(fs.existsSync(`${logFile}.1`), true);
    assert.equal(fs.existsSync(`${logFile}.2`), true);
    assert.equal(fs.readFileSync(logFile, 'utf8').includes('secret-token-value'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--doctor --json returns valid diagnostics report without leaking secrets', () => {
  const home = tempDir('al-doc-');
  try {
    const out = execFileSync(process.execPath, [hostMainJs, '--doctor', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, AGENTLINK_HOME: home },
      timeout: 15_000,
    });
    const report = JSON.parse(out) as {
      ok: boolean;
      protocol: string;
      agents: Array<{ id: string }>;
      browserManifests: Array<{ browser: string }>;
      lockfile: { managedSkills: number; managedMcpServers: number };
    };
    assert.equal(report.ok, true);
    assert.equal(report.protocol, 'v1');
    assert.ok(Array.isArray(report.agents));
    assert.ok(report.browserManifests.length >= 4);
    assert.equal(report.lockfile.managedSkills, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
