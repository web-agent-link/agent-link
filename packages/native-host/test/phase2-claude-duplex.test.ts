import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { spawnPersistentProcess } from '../src/process.js';
import {
  CLAUDE_TURN2_STDIN_LIMIT_BYTES,
  ClaudeDuplexTransport,
  buildClaudePersistentArgs,
} from '../src/runtime/claude.js';
import { BinaryCache, supportsClaudeDuplexStreamJson } from '../src/runtime/resolve-bin.js';

const MOCK_CLAUDE_SCRIPT = `
  let buf = '';
  let turn = 0;
  let permMode = 'plan';
  let model = 'sonnet';
  let activeTimer = null;
  let interrupted = false;
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let awaitingPerm = false;
  let permTurnText = '';

  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);

      if (msg.type === 'control_request') {
        const sub = msg.request?.subtype;
        if (sub === 'interrupt') {
          interrupted = true;
          if (activeTimer) {
            clearTimeout(activeTimer);
            activeTimer = null;
          }
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
          send({ type: 'result', session_id: 'cl_warm', is_error: false, stop_reason: 'interrupted' });
        } else if (sub === 'set_permission_mode') {
          permMode = msg.request.mode;
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
        } else if (sub === 'set_model') {
          model = msg.request.model;
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
        }
        continue;
      }

      if (msg.type === 'control_response' && awaitingPerm) {
        awaitingPerm = false;
        const behavior = msg.response?.response?.behavior;
        send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'perm=' + behavior } } });
        send({ type: 'result', session_id: 'cl_warm', is_error: false });
        continue;
      }

      if (msg.type === 'user') {
        turn += 1;
        const text = msg.message?.content?.[0]?.text ?? '';
        if (text === 'slow') {
          interrupted = false;
          send({ type: 'stream_event', session_id: 'cl_warm', event: { delta: { type: 'text_delta', text: 'working...' } } });
          activeTimer = setTimeout(() => {
            if (!interrupted) send({ type: 'result', session_id: 'cl_warm', is_error: false });
          }, 5000);
        } else if (text === 'ask_write') {
          awaitingPerm = true;
          send({ type: 'control_request', request_id: 'perm_1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { path: 'a.ts' } } });
        } else if (text === 'with_bg_notif') {
          send({ type: 'result', origin: { kind: 'task-notification' }, session_id: 'cl_warm', is_error: false });
          send({ type: 'stream_event', session_id: 'cl_warm', event: { delta: { type: 'text_delta', text: 'real-after-notif' } } });
          send({ type: 'result', session_id: 'cl_warm', is_error: false });
        } else {
          send({ type: 'stream_event', session_id: 'cl_warm', event: { type: 'message_start' } });
          send({ type: 'stream_event', session_id: 'cl_warm', event: { delta: { type: 'text_delta', text: 't' + turn + ':' + process.pid + ':' + permMode + ':' + model + ':' + text } } });
          send({ type: 'assistant', session_id: 'cl_warm', message: { content: [{ type: 'text', text: 'DUPLICATE' }] } });
          send({ type: 'result', session_id: 'cl_warm', is_error: false });
        }
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
`;

test('buildClaudePersistentArgs emits duplex stream-json flags and probe checks --help output', async () => {
  const args = buildClaudePersistentArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'ignored-on-argv',
    cwd: '/ws',
    permissionMode: 'read-only',
    mcpConfigFile: '/tmp/mcp.json',
  });
  assert.ok(args.includes('--input-format') && args.includes('stream-json'));
  assert.ok(args.includes('--output-format') && args.includes('stream-json'));
  assert.ok(args.includes('--permission-prompt-tool') && args.includes('stdio'));
  assert.ok(args.includes('--include-partial-messages'));
  assert.ok(args.includes('--mcp-config') && args.includes('/tmp/mcp.json'));
  assert.equal(args.includes('ignored-on-argv'), false);

  let probeCalls = 0;
  const cache = new BinaryCache({
    probeHelpFn: async () => {
      probeCalls += 1;
      return 'Usage: claude --input-format --output-format --permission-prompt-tool --include-partial-messages';
    },
  });
  const fakeExec = { executable: '/bin/claude', baseArgs: [], originalPath: '/bin/claude' };
  const h1 = await cache.probeHelp(fakeExec, '2.1.0');
  const h2 = await cache.probeHelp(fakeExec, '2.1.0');
  assert.equal(probeCalls, 1);
  assert.equal(supportsClaudeDuplexStreamJson(h1), true);
  assert.equal(supportsClaudeDuplexStreamJson(h2), true);
  assert.equal(supportsClaudeDuplexStreamJson('Usage: claude --print'), false);
});

test('ClaudeDuplexTransport runs multiple turns on 1 PID, interrupts non-destructively, filters task-notification, routes permissions, updates config, and guards >128 KiB Turn 2+', async () => {
  const proc = spawnPersistentProcess({
    executable: process.execPath,
    args: ['-e', MOCK_CLAUDE_SCRIPT],
    cwd: os.tmpdir(),
  });
  const transport = new ClaudeDuplexTransport(proc, {
    initialPermissionMode: 'read-only',
    initialModel: 'sonnet',
    interruptGraceMs: 1_500,
  });
  const pid = transport.pid;

  try {
    // Turn 1: deduplicates assistant text & records agentSessionId
    const ev1: AgentStreamEvent[] = [];
    const out1 = await transport.executeTurn({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'one',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => ev1.push(e),
    });
    assert.equal(out1.exitCode, 0);
    assert.equal(out1.agentSessionId, 'cl_warm');
    assert.equal(ev1.filter((e) => e.type === 'delta').map((e) => e.text).join(''), `t1:${pid}:plan:sonnet:one`);

    // Stray task-notification result must NOT prematurely terminate the turn
    const evBg: AgentStreamEvent[] = [];
    const outBg = await transport.executeTurn({
      runId: 'r2',
      sessionId: 's1',
      prompt: 'with_bg_notif',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => evBg.push(e),
    });
    assert.equal(outBg.exitCode, 0);
    assert.equal(evBg.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'real-after-notif');

    // Permission broker denies Write in read-only mode and emits permission_request hook
    const evPerm: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r3',
      sessionId: 's1',
      prompt: 'ask_write',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => evPerm.push(e),
    });
    assert.ok(evPerm.some((e) => e.type === 'permission_request' && e.tool === 'Write'));
    assert.equal(evPerm.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'perm=deny');

    // Mid-turn interrupt keeps the warm worker alive!
    const pSlow = transport.executeTurn({
      runId: 'r_slow',
      sessionId: 's1',
      prompt: 'slow',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: () => {},
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await transport.cancelTurn('r_slow'), true);
    const outSlow = await pSlow;
    assert.equal(outSlow.cancelled, true);
    assert.equal(transport.isAlive, true, 'interrupt must keep warm worker alive');

    // Dynamic updateConfig updates mode & model without respawning
    assert.equal(await transport.updateConfig({ permissionMode: 'workspace-write', model: 'opus' }), true);
    const evAfter: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r4',
      sessionId: 's1',
      prompt: 'four',
      permissionMode: 'workspace-write',
      timeoutMs: 5_000,
      onEvent: (e) => evAfter.push(e),
    });
    assert.equal(evAfter.filter((e) => e.type === 'delta').map((e) => e.text).join(''), `t5:${pid}:acceptEdits:opus:four`);

    // Turn 2+ >128 KiB prompt triggers safe recycle signal carrying agentSessionId
    const huge = await transport.executeTurn({
      runId: 'r_huge',
      sessionId: 's1',
      prompt: 'H'.repeat(CLAUDE_TURN2_STDIN_LIMIT_BYTES + 1024),
      permissionMode: 'workspace-write',
      timeoutMs: 5_000,
      onEvent: () => {},
    });
    assert.equal(huge.recycle, true);
    assert.equal(huge.crashed, true);
    assert.equal(huge.agentSessionId, 'cl_warm');
  } finally {
    await transport.close();
  }
});
