import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildGrokArgs, createGrokStreamParser } from '../src/runtime/grok.js';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';

test('grok builtin adapter is registered, wires flags, and gates --yolo/--trust', () => {
  const adapter = createBuiltinAdapters().find((a) => a.id === 'grok');
  assert.ok(adapter);

  const blocked = buildGrokArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'review',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    grok: { yolo: true, trust: true, continueLast: true },
  });
  assert.ok(!blocked.args.includes('--yolo'));
  assert.ok(!blocked.args.includes('--trust'));
  assert.ok(blocked.args.includes('-c'));

  const allowed = buildGrokArgs({
    runId: 'r2',
    sessionId: 's2',
    agentSessionId: 'gk_7',
    prompt: 'review',
    cwd: '/ws',
    model: 'grok-code-fast',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    grok: {
      outputFormat: 'streaming-json',
      worktree: 'pr-42',
      sandbox: 'read-only',
      deny: ['Bash(rm -rf *)', 'Write(/etc/*)'],
      maxTurns: 5,
      trust: true,
      yolo: true,
    },
  });
  const a = allowed.args;
  assert.ok(a.includes('-r') && a.includes('gk_7'));
  assert.ok(a.includes('-w') && a.includes('pr-42'));
  assert.ok(a.includes('--sandbox') && a.includes('read-only'));
  assert.equal(a.filter((t) => t === '--deny').length, 2);
  assert.ok(a.includes('--max-turns') && a.includes('5'));
  assert.ok(a.includes('--trust'));
  assert.ok(a.includes('--yolo'));
});

test('createGrokStreamParser handles streaming-json events and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createGrokStreamParser((e) => events.push(e), 's_grok');
  parser.pushStdoutLine(JSON.stringify({ session_id: 'gk_1', text: 'Hello ' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_use', name: 'Bash' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_result', name: 'Bash', ok: true }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', is_error: false }));
  parser.pushStdoutLine(JSON.stringify({ type: 'error', message: 'boom' }));
  parser.pushStdoutLine('plain line');

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'gk_1'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'Bash'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'Bash' && e.ok === true));
  assert.ok(events.some((e) => e.type === 'result_meta' && e.isError === false));
  assert.ok(events.some((e) => e.type === 'error' && e.message === 'boom'));
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'Hello plain line\n');
});
