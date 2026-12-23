import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildCursorArgs, createCursorStreamParser } from '../src/runtime/cursor.js';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';

test('cursor builtin adapter is registered, wires flags, and gates --approve-mcps', () => {
  const adapter = createBuiltinAdapters().find((a) => a.id === 'cursor');
  assert.ok(adapter);

  const blocked = buildCursorArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'refactor',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    cursor: { approveMcps: true, continueLast: true },
  });
  assert.ok(!blocked.args.includes('--approve-mcps'));
  assert.ok(blocked.args.includes('--stream-partial-output'));
  assert.ok(blocked.args.includes('--continue'));

  const allowed = buildCursorArgs({
    runId: 'r2',
    sessionId: 's2',
    agentSessionId: 'cu_9',
    prompt: 'refactor',
    cwd: '/ws',
    model: 'sonnet-4',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    cursor: { approveMcps: true },
  });
  assert.ok(allowed.args.includes('--resume') && allowed.args.includes('cu_9'));
  assert.ok(allowed.args.includes('--approve-mcps'));
});

test('createCursorStreamParser handles stream-json events and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createCursorStreamParser((e) => events.push(e), 's_cursor');
  parser.pushStdoutLine(JSON.stringify({ session_id: 'cu_1', type: 'assistant', message: { content: [{ type: 'text', text: 'Hi ' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_call', subtype: 'started', tool_call: { name: 'Read' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_call', subtype: 'completed', tool_call: { name: 'Read' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', is_error: false }));
  parser.pushStdoutLine('plain line');

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'cu_1'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'Read'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'Read' && e.ok === true));
  assert.ok(events.some((e) => e.type === 'result_meta' && e.isError === false));
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'Hi plain line\n');
});
