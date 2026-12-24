import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';

function collectEvents(agentId: string, stdoutLines: string[], stderrLines: string[] = []): AgentStreamEvent[] {
  const adapter = createBuiltinAdapters().find((a) => a.id === agentId)!;
  const events: AgentStreamEvent[] = [];
  const parser = adapter.createParser((e) => events.push(e), `s_${agentId}`);
  for (const line of stdoutLines) parser.pushStdoutLine(line);
  for (const line of stderrLines) parser.pushStderrLine(line);
  return events;
}

test('CLI fixture: claude stream-json quirks, partial deltas, tool_use, malformed line fallback', () => {
  const events = collectEvents(
    'claude',
    [
      JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl_abc' }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part 1 ' } } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }),
      JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Part 2' } } }),
      JSON.stringify({ type: 'result', result: 'Part 1 Part 2' }), // must NOT duplicate streamed text
      'non-json banner line',
      '{truncated json',
    ],
    ['warn line'],
  );

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'cl_abc'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'Bash'));
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'Part 1 Part 2non-json banner line\n{truncated json\n');
  assert.ok(events.some((e) => e.type === 'stderr' && e.text.includes('warn line')));
});

test('CLI fixture: codex exec --json thread_id, command_execution, and agent_message', () => {
  const events = collectEvents('codex', [
    JSON.stringify({ type: 'thread.started', thread_id: 'cx_99' }),
    JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'ls -la' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls -la', exit_code: 0 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done!' } }),
  ]);

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'cx_99'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'shell' && e.summary === 'ls -la'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.ok === true));
  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'Done!\n'));
});

test('CLI fixture: copilot --output-format json deltas, deduplicated full message, and plain text fallback', () => {
  const events = collectEvents('copilot', [
    JSON.stringify({ sessionId: 'cp_42', type: 'assistant.message_delta', data: { deltaContent: 'Hi ' } }),
    JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'there!' } }),
    JSON.stringify({ type: 'assistant.message', data: { content: 'Hi there!' } }),
    JSON.stringify({ text: ' trailing' }),
  ]);

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'cp_42'));
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'Hi there! trailing');
});

test('CLI fixture: gemini plain-text stdout and stderr passthrough', () => {
  const events = collectEvents('gemini', ['line 1', 'line 2'], ['Loaded config']);
  assert.deepEqual(events, [
    { type: 'delta', text: 'line 1\n' },
    { type: 'delta', text: 'line 2\n' },
    { type: 'stderr', text: 'Loaded config\n' },
  ]);
});
