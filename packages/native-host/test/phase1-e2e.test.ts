import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRequest, isResponseEnvelope, type AgentInfo, type HealthInfo } from '@web-agent-link/protocol';
import { encodeFrame, NativeFrameDecoder } from '../src/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const hostMainJs = path.resolve(__dirname, '..', 'src', 'main.js');

test('Phase 1 E2E: spawned agentlink-host handles real binary stdin/stdout framing and exits on EOF', async () => {
  const child = spawn(process.execPath, [hostMainJs], {
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const decoder = new NativeFrameDecoder();
  const responses = new Map<string, unknown>();
  let stderr = '';

  const waitForCount = (count: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} responses (got ${responses.size})`)), 15_000);
      child.stdout.on('data', (chunk: Buffer) => {
        try {
          for (const msg of decoder.push(chunk)) {
            if (isResponseEnvelope(msg)) {
              responses.set(msg.id, msg);
              if (responses.size >= count) {
                clearTimeout(timer);
                resolve();
              }
            }
          }
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
    });

  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  try {
    const done = waitForCount(4);
    child.stdin.write(encodeFrame(makeRequest('e1', 'ping')));
    child.stdin.write(encodeFrame(makeRequest('e2', 'health')));
    child.stdin.write(encodeFrame(makeRequest('e3', 'agents.list')));
    child.stdin.write(encodeFrame({ bad: 'payload' }));

    await done;

    const r1 = responses.get('e1') as { ok: boolean; data?: { protocol: string } };
    assert.equal(r1.ok, true);
    assert.equal(r1.data?.protocol, 'v1');

    const r2 = responses.get('e2') as { ok: boolean; data?: HealthInfo };
    assert.equal(r2.ok, true);
    assert.equal(r2.data?.engine, 'ts');

    const r3 = responses.get('e3') as { ok: boolean; data?: { agents: AgentInfo[] } };
    assert.equal(r3.ok, true);
    assert.ok(Array.isArray(r3.data?.agents));
    // Validate schema of any detected agents (CI runners may not have local CLIs installed)
    for (const agent of r3.data!.agents) {
      assert.equal(typeof agent.id, 'string');
      assert.equal(typeof agent.label, 'string');
      assert.equal(typeof agent.available, 'boolean');
    }
    if (process.env.AGENTLINK_EXPECT_CLAUDE === '1') {
      const detectedIds = r3.data!.agents.map((a) => a.id);
      assert.ok(detectedIds.includes('claude'), `Expected claude in detected agents: ${detectedIds.join(',')}`);
    }

    // Close stdin and confirm clean zero-daemon exit
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('close', resolve);
      child.stdin.end();
    });
    assert.equal(exitCode, 0, `host stderr: ${stderr}`);
    assert.equal(stderr.trim(), '', 'stdout/stderr should stay quiet during normal operation');
  } finally {
    if (!child.killed && child.exitCode === null) {
      child.kill();
    }
  }
});
