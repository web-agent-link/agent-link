import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { createClaudeStreamParser } from '../src/runtime/claude.js';
import { createCopilotStreamParser } from '../src/runtime/copilot.js';
import { createCursorStreamParser } from '../src/runtime/cursor.js';
import { attachLineScanner } from '../src/process.js';

test('Claude parser suppresses duplicate assistant text/thinking after stream deltas while preserving synthetic and non-partial messages', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createClaudeStreamParser((e) => events.push(e), 's1');

  parser.pushStdoutLine(JSON.stringify({ type: 'stream_event', event: { type: 'message_start' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: 'Step ' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'thinking_delta', thinking: '1' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'thinking', thinking: 'Step 1' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Hello ' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'world' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Hello world' }] } }));
  // Synthetic error/refusal message must STILL surface even after streamed text
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { id: 'm2', model: '<synthetic>', content: [{ type: 'text', text: ' [Refusal]' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', result: 'Hello world' }));

  // Non-partial turn (no stream_event deltas) must still emit assistant text/thinking
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { id: 'm3', model: 'claude-sonnet-4-5', content: [{ type: 'thinking', thinking: 'T2' }, { type: 'text', text: ' Fallback' }] } }));

  const thinking = events.filter((e) => e.type === 'thinking').map((e) => e.text).join('');
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(thinking, 'Step 1T2');
  assert.equal(text, 'Hello world [Refusal] Fallback');
});

test('Copilot parser deduplicates assistant.message after deltas while preserving non-delta messages', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createCopilotStreamParser((e) => events.push(e), 's2');

  // Streamed message with messageId
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'msg1', deltaContent: 'A' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message_delta', data: { messageId: 'msg1', deltaContent: 'B' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message', data: { messageId: 'msg1', content: 'AB' } }));
  // Non-delta message with distinct messageId must emit
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message', data: { messageId: 'msg2', content: 'C' } }));
  // Streamed without messageId -> deduplicated, then resets so next non-delta emits
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'D' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message', data: { content: 'D' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message', data: { content: 'E' } }));

  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'ABCDE');
});

test('Cursor parser deduplicates final accumulated assistant snapshot after partial chunks', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createCursorStreamParser((e) => events.push(e), 's3');

  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hel' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'lo!' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello!' }] } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', is_error: false }));

  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'Hello!');
});

test('attachLineScanner splits strictly on LF, preserves U+2028/U+2029 and UTF-8 across chunk splits, and enforces maxLineBytes', async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const overflows: number[] = [];

  attachLineScanner(stream, (l) => lines.push(l), {
    maxLineBytes: 64,
    onOverflow: (max) => overflows.push(max),
  });

  const ended = new Promise<void>((resolve) => stream.once('end', resolve));
  const payload = JSON.stringify({ text: 'a\u2028b\u2029c 🚀' });
  const buf = Buffer.from(`${payload}\r\nsecond`, 'utf8');
  // Split right inside multi-byte UTF-8 sequences
  stream.write(buf.subarray(0, 12));
  stream.write(buf.subarray(12, 20));
  stream.write(buf.subarray(20));
  stream.write('\n');
  // Oversized line dropped cleanly while next valid line still parses
  stream.write(`${'X'.repeat(100)}\n`);
  stream.write('tail-no-newline');
  stream.end();
  await ended;

  assert.equal(lines.length, 3);
  assert.deepEqual(JSON.parse(lines[0]!), { text: 'a\u2028b\u2029c 🚀' });
  assert.equal(lines[1], 'second');
  assert.equal(lines[2], 'tail-no-newline');
  assert.deepEqual(overflows, [64]);
});
