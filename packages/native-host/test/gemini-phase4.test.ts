import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildGeminiArgs, createGeminiStreamParser } from '../src/runtime/gemini.js';

test('buildGeminiArgs wires GeminiRunOptions, caps include-directories at 5, and gates yolo', () => {
  const blocked = buildGeminiArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'check',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    gemini: { approvalMode: 'yolo', yolo: true },
  });
  assert.ok(!blocked.args.includes('yolo'));
  assert.ok(!blocked.args.includes('--yolo'));

  const full = buildGeminiArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'analyze',
    cwd: '/ws',
    model: 'gemini-2.5-pro',
    permissionMode: 'default',
    allowUnsafeModes: true,
    gemini: {
      sandbox: true,
      outputFormat: 'stream-json',
      approvalMode: 'auto_edit',
      includeDirectories: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'],
    },
  });
  const a = full.args;
  assert.ok(a.includes('-s'));
  assert.ok(a.includes('-m') && a.includes('gemini-2.5-pro'));
  assert.ok(a.includes('--output-format') && a.includes('stream-json'));
  assert.ok(a.includes('--approval-mode') && a.includes('auto_edit'));
  assert.equal(a[a.indexOf('--include-directories') + 1], 'd1,d2,d3,d4,d5');
});

test('createGeminiStreamParser handles stream-json events and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createGeminiStreamParser((e) => events.push(e), 's_gemini');

  parser.pushStdoutLine(JSON.stringify({ type: 'init', session_id: 'gm_1', model: 'gemini-2.5-pro' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_use', tool_id: 't1', tool_name: 'Bash', parameters: { cmd: 'ls' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool_result', tool_id: 't1', status: 'success', output: 'ok' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'message', role: 'assistant', content: 'Done!' }));
  parser.pushStdoutLine(JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 100, output_tokens: 40, total_cost_usd: 0.002 } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'error', message: 'minor warning' }));
  parser.pushStdoutLine('plain text');

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'gm_1'));
  assert.ok(events.some((e) => e.type === 'init' && e.model === 'gemini-2.5-pro'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'Bash' && e.toolUseId === 't1'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'Bash' && e.ok === true && e.output === 'ok'));
  assert.ok(events.some((e) => e.type === 'result_meta' && e.totalCostUsd === 0.002));
  assert.ok(events.some((e) => e.type === 'error' && e.message === 'minor warning'));
  assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'Done!plain text\n');
});
