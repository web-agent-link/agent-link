import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildOpenCodeArgs, createOpenCodeStreamParser } from '../src/runtime/opencode.js';

test('buildOpenCodeArgs wires OpenCodeRunOptions flags and gates --auto', () => {
  const blocked = buildOpenCodeArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'check',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    opencode: { auto: true },
  });
  assert.ok(!blocked.args.includes('--auto'));

  const full = buildOpenCodeArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'review',
    cwd: '/ws',
    model: 'anthropic/claude-sonnet-4-5',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    opencode: {
      format: 'json',
      agent: 'build',
      continueLast: true,
      files: ['src/a.ts', 'src/b.ts'],
      share: true,
      attach: true,
      auto: true,
      standalone: true,
    },
  });
  const a = full.args;
  assert.equal(a[0], 'run');
  assert.ok(a.includes('--format') && a.includes('json'));
  assert.ok(a.includes('--model') && a.includes('anthropic/claude-sonnet-4-5'));
  assert.ok(a.includes('--continue'));
  assert.ok(a.includes('--agent') && a.includes('build'));
  assert.equal(a.filter((t) => t === '-f').length, 2);
  assert.ok(a.includes('--share'));
  assert.ok(a.includes('--attach'));
  assert.ok(a.includes('--auto'));
  assert.ok(a.includes('--standalone'));
  assert.equal(a.at(-1), 'review');
});

test('createOpenCodeStreamParser handles NDJSON events and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createOpenCodeStreamParser((e) => events.push(e), 's_opencode');

  parser.pushStdoutLine(JSON.stringify({ type: 'reasoning', sessionID: 'oc_1', part: { text: 'Thinking...' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'text', part: { text: 'Hello ' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_use', part: { tool: 'bash', callID: 'c1', state: { status: 'running', input: { command: 'ls' } } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_use', part: { tool: 'bash', callID: 'c1', state: { status: 'completed', output: 'ok' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'step_finish', part: { cost: 0.01, tokens: { input: 200, output: 50 } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'error', error: { message: 'boom' } }));
  parser.pushStdoutLine('plain line');

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'oc_1'));
  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'Thinking...'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'bash' && e.toolUseId === 'c1'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'bash' && e.ok === true && e.output === 'ok'));
  assert.ok(events.some((e) => e.type === 'result_meta' && e.totalCostUsd === 0.01));
  assert.ok(events.some((e) => e.type === 'error' && e.message === 'boom'));
  const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(deltas, 'Hello plain line\n');
});
