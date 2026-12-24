import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import type { AgentStreamEvent, McpServerSpec } from '@web-agent-link/protocol';
import { buildAcpMcpServersPayload } from '../src/mcp.js';
import { JsonRpcStdioClient } from '../src/runtime/jsonrpc-stdio.js';
import {
  ACP_PROTOCOL_VERSION,
  AcpWorkerTransport,
  getAcpLaunchArgs,
  supportsAcpFlag,
} from '../src/runtime/acp.js';

const MOCK_ACP_SCRIPT = `
  const mode = process.argv.includes('--load-only') ? 'load-only' : 'resume';
  let buf = '';
  let promptTimer = null;
  let activePromptId = null;
  let permReply = null;
  const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
  const seen = { initialize: null, sessionCall: null, mcpServers: null };

  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);

      if (msg.method === 'initialize') {
        seen.initialize = msg.params;
        send({
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              mcpCapabilities: { http: true, sse: false },
              sessionCapabilities: mode === 'resume' ? { resume: {} } : {},
            },
          },
        });
      } else if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
        seen.sessionCall = msg.method;
        seen.mcpServers = msg.params.mcpServers;
        if (msg.method === 'session/load') {
          // Simulate history replay flood that MUST be muted by AcpWorkerTransport!
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE_HISTORY' } } } });
        }
        send({ id: msg.id, result: { sessionId: msg.params.sessionId || 'acp_new_1' } });
      } else if (msg.method === 'session/cancel') {
        if (promptTimer) {
          clearTimeout(promptTimer);
          promptTimer = null;
        }
        if (activePromptId !== null) {
          send({ id: activePromptId, result: { stopReason: 'cancelled' } });
          activePromptId = null;
        }
      } else if (msg.method === 'session/prompt') {
        const text = msg.params.prompt[0].text;
        if (text === 'slow') {
          activePromptId = msg.id;
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working' } } } });
          promptTimer = setTimeout(() => {
            activePromptId = null;
            send({ id: msg.id, result: { stopReason: 'end_turn' } });
          }, 5000);
        } else if (text === 'ask_perm') {
          activePromptId = msg.id;
          send({
            id: 'perm_req_1',
            method: 'session/request_permission',
            params: {
              toolCall: { toolCallId: 'tc_perm', title: 'Write', rawInput: { file: 'x.ts' } },
              options: [
                { optionId: 'allow_1', kind: 'allow_once', name: 'Allow' },
                { optionId: 'deny_1', kind: 'reject_once', name: 'Deny' },
              ],
            },
          });
        } else {
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think:' } } } });
          send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read', rawInput: { path: 'a' } } } });
          send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed', content: 'ok-file' } } });
          send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(seen) } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      } else if (msg.id === 'perm_req_1') {
        permReply = msg.result;
        send({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: permReply.outcome.optionId } } } });
        send({ id: activePromptId, result: { stopReason: 'end_turn' } });
        activePromptId = null;
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
`;

test('buildAcpMcpServersPayload omits type on stdio and filters http/sse by agentCapabilities', () => {
  const specs: McpServerSpec[] = [
    { name: 'local', transport: 'stdio', command: '/usr/bin/mcp', args: ['--s'], env: { A: '1' }, scope: 'session' },
    { name: 'remote-http', transport: 'http', url: 'https://a.local/mcp', headers: { X: '1' }, scope: 'session' },
    { name: 'remote-sse', transport: 'sse', url: 'https://b.local/sse', scope: 'session' },
  ];

  const payload = buildAcpMcpServersPayload(specs, { http: true, sse: false });
  assert.equal(payload.length, 2);
  assert.equal('type' in payload[0]!, false, 'ACP v1 stdio entry must omit type field');
  assert.equal(payload[0]?.command, '/usr/bin/mcp');
  assert.equal(payload[1]?.type, 'http');
  assert.equal(payload[1]?.name, 'remote-http');
});

test('getAcpLaunchArgs and supportsAcpFlag cover Wave 1 and Wave 2 agents', () => {
  assert.deepEqual(getAcpLaunchArgs('copilot'), ['--acp', '--stdio']);
  assert.deepEqual(getAcpLaunchArgs('gemini', '--acp'), ['--acp']);
  assert.deepEqual(getAcpLaunchArgs('gemini', '--experimental-acp'), ['--experimental-acp']);
  assert.deepEqual(getAcpLaunchArgs('opencode'), ['acp']);
  assert.deepEqual(getAcpLaunchArgs('cursor'), ['acp']);
  assert.deepEqual(getAcpLaunchArgs('kiro'), ['acp']);
  assert.deepEqual(getAcpLaunchArgs('grok'), ['agent', 'stdio']);
  assert.equal(getAcpLaunchArgs('agy'), null);
  assert.equal(supportsAcpFlag('gemini', 'Usage: gemini --experimental-acp'), true);
  assert.equal(supportsAcpFlag('copilot', 'Usage: copilot --acp --stdio'), true);
});

test('AcpWorkerTransport negotiates v1, prefers session/resume, maps updates, answers permissions, and cancels non-destructively', async () => {
  const client = JsonRpcStdioClient.spawn({
    executable: process.execPath,
    args: ['-e', MOCK_ACP_SCRIPT],
    cwd: os.tmpdir(),
  });
  const transport = new AcpWorkerTransport(client, {
    cwd: '/ws',
    agentSessionId: 'prev_sess',
    permissionMode: 'read-only',
    mcpSpecs: [
      { name: 'http-ok', transport: 'http', url: 'https://ok.local/mcp', scope: 'session' },
      { name: 'sse-skip', transport: 'sse', url: 'https://skip.local/sse', scope: 'session' },
    ],
  });

  try {
    await transport.initialize();
    const ev1: AgentStreamEvent[] = [];
    const out1 = await transport.executeTurn({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'inspect',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => ev1.push(e),
    });
    assert.equal(out1.exitCode, 0);
    assert.ok(ev1.some((e) => e.type === 'thinking' && e.text === 'think:'));
    assert.ok(ev1.some((e) => e.type === 'tool_use' && e.name === 'Read' && e.toolUseId === 'tc1'));
    assert.ok(ev1.some((e) => e.type === 'tool_result' && e.name === 'Read' && e.ok === true && e.output === 'ok-file'));

    const seen = JSON.parse(ev1.filter((e) => e.type === 'delta').map((e) => e.text).join('')) as {
      initialize: { protocolVersion: number };
      sessionCall: string;
      mcpServers: Array<{ name: string }>;
    };
    assert.equal(seen.initialize.protocolVersion, ACP_PROTOCOL_VERSION);
    assert.equal(seen.sessionCall, 'session/resume');
    assert.deepEqual(seen.mcpServers.map((m) => m.name), ['http-ok']);

    // Permission request denied in read-only mode
    const evPerm: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r2',
      sessionId: 's1',
      prompt: 'ask_perm',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => evPerm.push(e),
    });
    assert.ok(evPerm.some((e) => e.type === 'permission_request' && e.tool === 'Write'));
    assert.equal(evPerm.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'deny_1');

    // Non-destructive session/cancel keeps ACP worker alive
    const pSlow = transport.executeTurn({
      runId: 'r_slow',
      sessionId: 's1',
      prompt: 'slow',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: () => {},
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await transport.cancelTurn('r_slow'), true);
    const outSlow = await pSlow;
    assert.equal(outSlow.cancelled, true);
    assert.equal(transport.isAlive, true);
  } finally {
    await transport.close();
  }
});

test('AcpWorkerTransport mutes session/update history replay during session/load fallback', async () => {
  const client = JsonRpcStdioClient.spawn({
    executable: process.execPath,
    args: ['-e', MOCK_ACP_SCRIPT, '--', '--load-only'],
    cwd: os.tmpdir(),
  });
  const transport = new AcpWorkerTransport(client, {
    cwd: '/ws',
    agentSessionId: 'old_sess',
  });

  try {
    await transport.initialize();
    const events: AgentStreamEvent[] = [];
    await transport.executeTurn({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'check',
      permissionMode: 'read-only',
      timeoutMs: 5_000,
      onEvent: (e) => events.push(e),
    });
    const combined = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    assert.equal(combined.includes('STALE_HISTORY'), false, 'replayed history must be muted during session/load');
    assert.equal(JSON.parse(combined).sessionCall, 'session/load');
  } finally {
    await transport.close();
  }
});
