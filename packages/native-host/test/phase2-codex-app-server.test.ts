import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { JsonRpcStdioClient } from '../src/runtime/jsonrpc-stdio.js';
import {
  CodexAppServerTransport,
  supportsCodexAppServer,
} from '../src/runtime/codex-app-server.js';

const MOCK_CODEX_APP_SERVER = `
  let buf = '';
  let initialized = false;
  let threadId = null;
  let turnSeq = 0;
  let busyTurnOnce = true;
  let slowTimer = null;
  let slowTurnId = null;
  let sawHeader = false;
  let seenExperimentalApi = null;
  let steerSeen = null;

  // Headerless NDJSON (no "jsonrpc": "2.0")
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);
      if ('jsonrpc' in msg) sawHeader = true;

      if (msg.method === 'initialize') {
        seenExperimentalApi = msg.params?.capabilities?.experimentalApi;
        send({ id: msg.id, result: { userAgent: 'mock-codex' } });
      } else if (msg.method === 'initialized') {
        initialized = true;
      } else if (msg.method === 'thread/start') {
        threadId = 'th_new_1';
        send({ id: msg.id, result: { thread: { id: threadId } } });
      } else if (msg.method === 'thread/resume') {
        threadId = msg.params.threadId;
        send({ id: msg.id, result: { thread: { id: threadId } } });
      } else if (msg.method === 'turn/start') {
        const text = msg.params.input[0].text;
        if (text === 'busy_once' && busyTurnOnce) {
          busyTurnOnce = false;
          send({ id: msg.id, error: { code: -32001, message: 'Busy' } });
          continue;
        }
        turnSeq += 1;
        const turnId = 'turn_' + turnSeq;
        send({ id: msg.id, result: { turn: { id: turnId } } });

        if (text === 'slow') {
          slowTurnId = turnId;
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'working...' } });
          slowTimer = setTimeout(() => {
            send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
          }, 5000);
        } else if (text === 'ask_approval') {
          send({
            id: 'apr_1',
            method: 'execCommandApproval',
            params: { callId: 'call_1', command: 'rm -rf dist' },
          });
          pendingTurnId = turnId;
        } else {
          send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, delta: 'plan:' } });
          send({ method: 'item/started', params: { threadId, turnId, item: { id: 'i1', type: 'commandExecution', command: 'ls' } } });
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'i1', type: 'commandExecution', command: 'ls', exitCode: 0, aggregatedOutput: 'README.md' } } });
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: 'Live-' } });
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: JSON.stringify({ initialized, sawHeader, seenExperimentalApi, pid: process.pid, steerSeen }) } });
          // Duplicate completed agentMessage MUST be suppressed since deltas were streamed
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'm1', type: 'agentMessage', text: 'DUPLICATE' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' }, usage: { inputTokens: 10, outputTokens: 5 } } });
        }
      } else if (msg.method === 'turn/interrupt') {
        if (slowTimer) {
          clearTimeout(slowTimer);
          slowTimer = null;
        }
        send({ id: msg.id, result: {} });
        send({ method: 'turn/completed', params: { threadId, turn: { id: slowTurnId, status: 'interrupted' } } });
      } else if (msg.method === 'turn/steer') {
        steerSeen = msg.params.input[0].text;
        send({ id: msg.id, result: { ok: true } });
      } else if (msg.id === 'apr_1') {
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId: pendingTurnId, delta: 'decision=' + msg.result.decision } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: pendingTurnId, status: 'completed' } } });
      }
    }
  });
  let pendingTurnId = null;
  process.stdin.on('end', () => process.exit(0));
`;

test('supportsCodexAppServer probes --help output cleanly', () => {
  assert.equal(supportsCodexAppServer('Commands:\n  exec\n  app-server\n'), true);
  assert.equal(supportsCodexAppServer('Commands:\n  exec\n'), false);
  assert.equal(supportsCodexAppServer(null), false);
});

test('CodexAppServerTransport runs headerless handshake, live deltas, -32001 retry, approvals, interrupt, and steer', async () => {
  const client = JsonRpcStdioClient.spawn(
    { executable: process.execPath, args: ['-e', MOCK_CODEX_APP_SERVER], cwd: os.tmpdir() },
    { omitJsonRpcHeader: true },
  );
  const transport = new CodexAppServerTransport(client, {
    cwd: '/ws',
    permissionMode: 'read-only',
  });

  try {
    await transport.initialize();
    assert.equal(transport.agentSessionId, 'th_new_1');

    // Turn 1 retries past transient -32001 busy error and streams live deltas without duplicate
    const ev1: AgentStreamEvent[] = [];
    const out1 = await transport.executeTurn({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'busy_once',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => ev1.push(e),
    });
    assert.equal(out1.exitCode, 0);
    assert.ok(ev1.some((e) => e.type === 'thinking' && e.text === 'plan:'));
    assert.ok(ev1.some((e) => e.type === 'tool_use' && e.name === 'shell' && e.summary === 'ls'));
    assert.ok(ev1.some((e) => e.type === 'tool_result' && e.name === 'shell' && e.ok === true && e.output === 'README.md'));
    const text1 = ev1.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    assert.equal(text1.includes('DUPLICATE'), false);
    const meta1 = JSON.parse(text1.replace(/^Live-/, '')) as {
      initialized: boolean;
      sawHeader: boolean;
      seenExperimentalApi: boolean;
      pid: number;
    };
    assert.equal(meta1.initialized, true);
    assert.equal(meta1.sawHeader, false);
    assert.equal(meta1.seenExperimentalApi, false);
    assert.equal(meta1.pid, transport.pid);

    // execCommandApproval denied in read-only mode
    const evApr: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r2',
      sessionId: 's1',
      prompt: 'ask_approval',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => evApr.push(e),
    });
    assert.ok(evApr.some((e) => e.type === 'permission_request' && e.tool === 'shell'));
    assert.equal(evApr.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'decision=denied');

    // Slow turn -> steer mid-turn -> interrupt cleanly keeping warm server alive!
    const pSlow = transport.executeTurn({
      runId: 'r_slow',
      sessionId: 's1',
      prompt: 'slow',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: () => {},
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await transport.steer('focus on tests'), true);
    assert.equal(await transport.cancelTurn('r_slow'), true);
    const outSlow = await pSlow;
    assert.equal(outSlow.cancelled, true);
    assert.equal(transport.isAlive, true);

    // Next turn reuses the exact same PID and confirms steer reached the server
    const evNext: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r3',
      sessionId: 's1',
      prompt: 'after',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => evNext.push(e),
    });
    const textNext = evNext.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    const metaNext = JSON.parse(textNext.replace(/^Live-/, '')) as { pid: number; steerSeen: string };
    assert.equal(metaNext.pid, transport.pid);
    assert.equal(metaNext.steerSeen, 'focus on tests');
  } finally {
    await transport.close();
  }
});
