import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runDoctorReport, formatDoctorReport } from '../src/doctor.js';
import { RotatingLogger } from '../src/logger.js';
import { NativeOutboundWriter } from '../src/protocol.js';
import { AcpWorkerTransport } from '../src/runtime/acp.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const MOCK_ACP_MODEL_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let selectedModel = null;
function send(obj) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
}
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: 'acp_model_1',
        models: {
          currentModelId: 'model-advertised-default',
          availableModels: [{ modelId: 'model-advertised-default' }, { modelId: 'auto' }],
        },
      },
    });
    return;
  }
  if (msg.method === 'session/set_model') {
    selectedModel = msg.params.modelId;
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'acp_model_1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'model=' + selectedModel } },
      },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

test('AcpWorkerTransport sends explicit session/set_model for advertised default and supports updateConfig', async () => {
  const cwd = tempDir('al-acp-model-');
  try {
    const transport = await AcpWorkerTransport.spawnAndInitialize(
      { executable: process.execPath, baseArgs: ['-e', MOCK_ACP_MODEL_SCRIPT], originalPath: 'mock-copilot' },
      [],
      { cwd, permissionMode: 'read-only' },
    );

    const d1: string[] = [];
    await transport.executeTurn({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'hi',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: (e) => {
        if (e.type === 'delta') d1.push(e.text);
      },
    });
    assert.equal(d1.join(''), 'model=model-advertised-default');

    assert.equal(await transport.updateConfig({ model: 'auto' }), true);
    const d2: string[] = [];
    await transport.executeTurn({
      runId: 'r2',
      sessionId: 's1',
      prompt: 'hi2',
      permissionMode: 'read-only',
      timeoutMs: 5000,
      onEvent: (e) => {
        if (e.type === 'delta') d2.push(e.text);
      },
    });
    assert.equal(d2.join(''), 'model=auto');
    await transport.close();
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('RotatingLogger.metric writes redacted structured JSON and omits undefined fields', async () => {
  const dir = tempDir('al-metric-');
  const logFile = path.join(dir, 'host.log');
  try {
    const logger = new RotatingLogger({ logFile, mirrorToStderr: false });
    logger.metric('run_complete', {
      agentId: 'claude',
      warmHit: true,
      durationMs: 42,
      token: 'sk-1234567890abcdefghijklmnop',
      ignored: undefined,
    });
    await logger.flush();
    const content = fs.readFileSync(logFile, 'utf8');
    assert.ok(content.includes('[METRIC]'));
    assert.ok(content.includes('"metric":"run_complete"'));
    assert.ok(content.includes('"warmHit":true'));
    assert.ok(!content.includes('sk-1234567890abcdefghijklmnop'));
    assert.ok(!content.includes('ignored'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('NativeOutboundWriter tracks drainCount when underlying stream applies backpressure', async () => {
  const sink = new PassThrough({ highWaterMark: 16 });
  const writer = new NativeOutboundWriter(sink);
  // Pause consumer to force backpressure on writes.
  writer.write('s1', { id: 's1', kind: 'event', event: { type: 'delta', text: 'a'.repeat(512) } });
  writer.write('s1', { id: 's1', kind: 'event', event: { type: 'delta', text: 'b'.repeat(512) } });
  assert.ok(writer.drainCount >= 1);
  sink.resume();
  await writer.flush();
  writer.close();
});

test('runDoctorReport includes transportMode per agent and concurrency config summary', async () => {
  const home = tempDir('al-doc-');
  try {
    const report = await runDoctorReport('0.2.1', home);
    assert.equal(report.ok, true);
    assert.equal(typeof report.concurrency.maxConcurrentRuns, 'number');
    assert.equal(typeof report.concurrency.maxWarmWorkers, 'number');
    assert.equal(typeof report.concurrency.deltaCoalesceMs, 'number');
    assert.equal(report.concurrency.enableSharedCodexAppServer, false);
    for (const a of report.agents) {
      assert.ok(
        ['persistent-stream-json', 'acp-v1', 'codex-app-server', 'codex-app-server-shared', 'one-shot'].includes(
          a.transportMode,
        ),
      );
    }
    const text = formatDoctorReport(report);
    assert.ok(text.includes('Concurrency & Warm Pool Config:'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
