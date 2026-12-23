import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildKiroArgs, createKiroStreamParser } from '../src/runtime/kiro.js';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';

test('kiro builtin adapter is registered, wires flags, and gates --trust-all-tools', () => {
  const adapter = createBuiltinAdapters().find((a) => a.id === 'kiro');
  assert.ok(adapter);

  const blocked = buildKiroArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'check',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    kiro: { trustAllTools: true },
  });
  assert.ok(!blocked.args.includes('--trust-all-tools'));
  assert.deepEqual(blocked.args.slice(0, 2), ['chat', '--no-interactive']);

  const allowed = buildKiroArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'check',
    cwd: '/ws',
    model: 'claude-sonnet-4-5',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    kiro: {
      agent: 'reviewer',
      trustTools: ['fs_read', 'fs_write'],
      trustAllTools: true,
      sandbox: true,
      requireMcpStartup: true,
      outputFormat: 'stream-json',
      agentEngine: 'v3',
    },
  });
  const a = allowed.args;
  assert.ok(a.includes('--agent') && a.includes('reviewer'));
  assert.ok(a.includes('--trust-tools') && a.includes('fs_read,fs_write'));
  assert.ok(a.includes('--trust-all-tools'));
  assert.ok(a.includes('--sandbox'));
  assert.ok(a.includes('--require-mcp-startup'));
  assert.ok(a.includes('--output-format') && a.includes('stream-json'));
  assert.ok(a.includes('--agent-engine') && a.includes('v3'));
});

test('createKiroStreamParser handles JSONL events and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createKiroStreamParser((e) => events.push(e));
  parser.pushStdoutLine(JSON.stringify({ text: 'Hello ' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_use', name: 'fs_read' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_result', name: 'fs_read', ok: true }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', is_error: false }));
  parser.pushStdoutLine(JSON.stringify({ type: 'error', message: 'boom' }));
  parser.pushStdoutLine('plain line');

  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'fs_read'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'fs_read' && e.ok === true));
  assert.ok(events.some((e) => e.type === 'result_meta' && e.isError === false));
  assert.ok(events.some((e) => e.type === 'error' && e.message === 'boom'));
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'Hello plain line\n');
});
