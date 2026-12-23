import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildCodexArgs, createCodexStreamParser } from '../src/runtime/codex.js';

test('buildCodexArgs wires CodexRunOptions flags and gates danger-full-access', () => {
  const blocked = buildCodexArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'check',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    codex: { sandboxMode: 'danger-full-access' },
  });
  assert.equal(blocked.args[blocked.args.indexOf('-s') + 1], 'read-only');

  const full = buildCodexArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'analyze',
    cwd: '/ws',
    model: 'gpt-5-codex',
    permissionMode: 'workspace-write',
    codex: {
      profile: 'ci',
      outputSchema: './schema.json',
      outputLastMessage: './out.json',
      images: ['./a.png', './b.png'],
      addDirs: ['../shared'],
      skipGitRepoCheck: false,
    },
  });
  const a = full.args;
  assert.ok(!a.includes('--skip-git-repo-check'));
  assert.ok(a.includes('--profile') && a.includes('ci'));
  assert.ok(a.includes('-m') && a.includes('gpt-5-codex'));
  assert.ok(a.includes('--output-schema') && a.includes('./schema.json'));
  assert.ok(a.includes('-o') && a.includes('./out.json'));
  assert.equal(a.filter((t) => t === '-i').length, 2);
  assert.ok(a.includes('--add-dir') && a.includes('../shared'));
  assert.equal(a.at(-1), 'analyze');

  const last = buildCodexArgs({
    runId: 'r3',
    sessionId: 's3',
    prompt: 'continue',
    cwd: '/ws',
    permissionMode: 'read-only',
    codex: { resumeLast: true },
  });
  assert.deepEqual(last.args.slice(0, 4), ['exec', 'resume', '--last', '--json']);
});

test('createCodexStreamParser handles reasoning, mcp_tool_call, file_change, turn.completed, and errors', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createCodexStreamParser((e) => events.push(e), 's_codex');

  parser.pushStdoutLine(JSON.stringify({ type: 'thread.started', thread_id: 'th_1' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'reasoning', text: 'Scanning files' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'item.started', item: { id: 'i1', type: 'mcp_tool_call', tool: 'search', arguments: { q: 'auth' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'mcp_tool_call', tool: 'search', status: 'completed', result: 'found 2 hits' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'file_change', status: 'completed', changes: [{ path: 'src/a.ts' }] } }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200 },
  }));
  parser.pushStdoutLine(JSON.stringify({ type: 'turn.failed', error: { message: 'Quota exceeded' } }));

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'th_1'));
  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'Scanning files'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'search' && e.toolUseId === 'i1'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'search' && e.ok === true && e.output === 'found 2 hits'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'file_change' && e.summary === 'src/a.ts'));

  const meta = events.find((e) => e.type === 'result_meta');
  assert.ok(meta && meta.type === 'result_meta');
  assert.deepEqual(meta.usage, { inputTokens: 1000, cacheReadInputTokens: 800, outputTokens: 200 });

  assert.ok(events.some((e) => e.type === 'error' && e.code === 'EXEC_FAILED' && e.message === 'Quota exceeded'));
});
