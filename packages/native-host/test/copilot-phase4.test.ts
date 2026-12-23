import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildCopilotArgs, createCopilotStreamParser } from '../src/runtime/copilot.js';

test('buildCopilotArgs wires CopilotRunOptions flags and gates --allow-all', () => {
  const blocked = buildCopilotArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'review',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    copilot: { allowAll: true },
  });
  assert.ok(!blocked.args.includes('--allow-all'));

  const allowed = buildCopilotArgs({
    runId: 'r2',
    sessionId: 's2',
    agentSessionId: 'cp_1',
    prompt: 'review',
    cwd: '/ws',
    model: 'claude-sonnet-4-5',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    copilot: {
      agent: 'reviewer',
      allowTools: ['shell(git diff *)'],
      denyTools: ['shell(rm *)'],
      allowAll: true,
      additionalMcpConfig: { mcpServers: {} },
      outputFormat: 'json',
    },
  });
  const a = allowed.args;
  assert.ok(a.includes('--resume=cp_1'));
  assert.ok(a.includes('--agent=reviewer'));
  assert.ok(a.includes('--allow-tool') && a.includes('shell(git diff *)'));
  assert.ok(a.includes('--deny-tool') && a.includes('shell(rm *)'));
  assert.ok(a.includes('--allow-all'));
  assert.ok(a.includes('--additional-mcp-config'));
});

test('createCopilotStreamParser handles session.start, tool execution lifecycle, deltas, and completion', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createCopilotStreamParser((e) => events.push(e), 's_copilot');

  parser.pushStdoutLine(JSON.stringify({ type: 'session.start', data: { sessionId: 'cp_99' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool.execution_start', data: { toolCallId: 'tc_1', toolName: 'shell', arguments: { cmd: 'ls' } } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'tool.execution_complete', data: { toolCallId: 'tc_1', success: true, output: 'README.md' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.message_delta', data: { deltaContent: 'Hello!' } }));
  parser.pushStdoutLine(JSON.stringify({ type: 'assistant.task_complete' }));

  assert.ok(events.some((e) => e.type === 'session' && e.agentSessionId === 'cp_99'));
  assert.ok(events.some((e) => e.type === 'tool_use' && e.name === 'shell' && e.toolUseId === 'tc_1'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.name === 'shell' && e.ok === true && e.output === 'README.md'));
  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'Hello!'));
  assert.ok(events.some((e) => e.type === 'result_meta'));
});
