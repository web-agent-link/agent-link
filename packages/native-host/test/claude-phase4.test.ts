import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildClaudeArgs, createClaudeStreamParser } from '../src/runtime/claude.js';

test('buildClaudeArgs maps default permission mode to "default" and blocks bypassPermissions by default', () => {
  const defaultCmd = buildClaudeArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: 'hello',
    cwd: '/ws',
    permissionMode: 'default',
  });
  const permIdx = defaultCmd.args.indexOf('--permission-mode');
  assert.equal(defaultCmd.args[permIdx + 1], 'default');

  const blockedBypass = buildClaudeArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'hello',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: false,
    claude: { permissionModeOverride: 'bypassPermissions' },
  });
  assert.equal(blockedBypass.args[blockedBypass.args.indexOf('--permission-mode') + 1], 'plan');

  const allowedBypass = buildClaudeArgs({
    runId: 'r3',
    sessionId: 's3',
    prompt: 'hello',
    cwd: '/ws',
    permissionMode: 'read-only',
    allowUnsafeModes: true,
    claude: { permissionModeOverride: 'bypassPermissions' },
  });
  assert.equal(allowedBypass.args[allowedBypass.args.indexOf('--permission-mode') + 1], 'bypassPermissions');
});

test('buildClaudeArgs wires all ClaudeRunOptions flags', () => {
  const cmd = buildClaudeArgs({
    runId: 'r1',
    sessionId: 's1',
    agentSessionId: 'sess_prev',
    prompt: 'review diff',
    cwd: '/ws',
    model: 'claude-sonnet-4-5',
    permissionMode: 'workspace-write',
    claude: {
      allowedTools: ['Read', 'Bash(git diff *)'],
      disallowedTools: ['Write'],
      tools: ['Read', 'Grep', 'Bash'],
      systemPrompt: 'sys',
      appendSystemPrompt: 'extra',
      maxTurns: 4,
      maxBudgetUsd: 1.5,
      fallbackModel: 'claude-haiku-4-5',
      effort: 'high',
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      forkSession: true,
      settingSources: ['project', 'local'],
      bare: true,
      addDirs: ['/extra-a', '/extra-b'],
      inlineMcpConfig: { mcpServers: {} },
      strictMcpConfig: true,
      inlineSettings: { model: 'claude-sonnet-4-5' },
      inlineAgents: { reviewer: { description: 'desc', prompt: 'p' } },
      pluginDirs: ['/plug'],
      disableSlashCommands: true,
      outputStyle: 'concise',
    },
  });

  const a = cmd.args;
  assert.ok(a.includes('--resume') && a.includes('sess_prev'));
  assert.ok(a.includes('--fork-session'));
  assert.ok(a.includes('--allowedTools') && a.includes('Read,Bash(git diff *)'));
  assert.ok(a.includes('--disallowedTools') && a.includes('Write'));
  assert.ok(a.includes('--tools') && a.includes('Read,Grep,Bash'));
  assert.ok(a.includes('--system-prompt') && a.includes('sys'));
  assert.ok(a.includes('--append-system-prompt') && a.includes('extra'));
  assert.ok(a.includes('--max-turns') && a.includes('4'));
  assert.ok(a.includes('--max-budget-usd') && a.includes('1.5'));
  assert.ok(a.includes('--fallback-model') && a.includes('claude-haiku-4-5'));
  assert.ok(a.includes('--effort') && a.includes('high'));
  assert.ok(a.includes('--json-schema'));
  assert.ok(a.includes('--setting-sources') && a.includes('project,local'));
  assert.ok(a.includes('--bare'));
  assert.equal(a.filter((t) => t === '--add-dir').length, 2);
  assert.ok(a.includes('--mcp-config'));
  assert.ok(a.includes('--strict-mcp-config'));
  assert.ok(a.includes('--settings'));
  assert.ok(a.includes('--agents'));
  assert.ok(a.includes('--plugin-dir') && a.includes('/plug'));
  assert.ok(a.includes('--disable-slash-commands'));
  assert.ok(a.includes('--output-style') && a.includes('concise'));
  assert.equal(a.at(-1), 'review diff');

  const fresh = buildClaudeArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: 'start',
    cwd: '/ws',
    permissionMode: 'read-only',
    claude: { continueLast: true },
  });
  assert.ok(fresh.args.includes('--continue'));
});

test('createClaudeStreamParser emits init, thinking, tool_use, tool_result, and result_meta without duplicating deltas', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createClaudeStreamParser((e) => events.push(e), 's_claude');

  parser.pushStdoutLine(JSON.stringify({
    type: 'system',
    subtype: 'init',
    session_id: 'cl_1',
    model: 'claude-sonnet-4-5',
    tools: ['Read', 'Bash'],
    mcp_servers: [{ name: 'docs', status: 'connected' }],
    slash_commands: ['/help'],
    skills: ['diff-review'],
    agents: ['reviewer'],
    permissionMode: 'plan',
  }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'stream_event',
    event: { delta: { type: 'thinking_delta', thinking: 'Planning...' } },
  }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'README.md' } }],
    },
  }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '# README', is_error: false }],
    },
  }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'stream_event',
    event: { delta: { type: 'text_delta', text: 'Done!' } },
  }));
  parser.pushStdoutLine(JSON.stringify({
    type: 'result',
    result: 'Done!',
    total_cost_usd: 0.012,
    num_turns: 2,
    stop_reason: 'end_turn',
    is_error: false,
    structured_output: { ok: true },
    usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 100 },
    permission_denials: [{ tool_name: 'Write', tool_use_id: 'tu_2', tool_input: { path: '/etc/hosts' } }],
  }));

  const init = events.find((e) => e.type === 'init');
  assert.ok(init && init.type === 'init');
  assert.equal(init.model, 'claude-sonnet-4-5');
  assert.deepEqual(init.mcpServers, [{ name: 'docs', status: 'connected' }]);
  assert.deepEqual(init.agents, ['reviewer']);

  assert.ok(events.some((e) => e.type === 'thinking' && e.text === 'Planning...'));

  const tu = events.find((e) => e.type === 'tool_use');
  assert.ok(tu && tu.type === 'tool_use' && tu.toolUseId === 'tu_1' && tu.name === 'Read');

  const tr = events.find((e) => e.type === 'tool_result');
  assert.ok(tr && tr.type === 'tool_result' && tr.name === 'Read' && tr.ok === true && tr.output === '# README');

  const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(deltas, 'Done!');

  const meta = events.find((e) => e.type === 'result_meta');
  assert.ok(meta && meta.type === 'result_meta');
  assert.equal(meta.totalCostUsd, 0.012);
  assert.equal(meta.numTurns, 2);
  assert.equal(meta.stopReason, 'end_turn');
  assert.deepEqual(meta.structuredOutput, { ok: true });
  assert.deepEqual(meta.usage, { inputTokens: 500, outputTokens: 120, cacheReadInputTokens: 100 });
  assert.equal(meta.permissionDenials?.[0]?.toolName, 'Write');
});
