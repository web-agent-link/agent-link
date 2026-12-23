import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION,
  WINDOW_CHANNEL,
  CHUNK_THRESHOLD_BYTES,
  MAX_INBOUND_FRAME_BYTES,
  isRequestEnvelope,
  isResponseEnvelope,
  isChunkEnvelope,
  isStreamEventEnvelope,
  isWindowMessage,
  makeRequest,
  makeResponse,
  makeError,
  makeErrorResponse,
  SCHEMAS,
  type ChatRequest,
  type ClaudeConfigPack,
} from '../src/index.js';

test('constants match protocol v1 and Chromium limits', () => {
  assert.equal(PROTOCOL_VERSION, 'v1');
  assert.ok(CHUNK_THRESHOLD_BYTES < 1024 * 1024);
  assert.equal(MAX_INBOUND_FRAME_BYTES, 64 * 1024 * 1024);
});

test('request envelope validator accepts valid requests and rejects malformed ones', () => {
  const valid = makeRequest('req-1', 'chat.stream', { agentId: 'claude', prompt: 'hi' });
  assert.equal(isRequestEnvelope(valid), true);

  assert.equal(isRequestEnvelope(null), false);
  assert.equal(isRequestEnvelope({ id: '', protocol: 'v1', type: 'ping' }), false);
  assert.equal(isRequestEnvelope({ id: '1', protocol: 'v2', type: 'ping' }), false);
  assert.equal(isRequestEnvelope({ id: '1', protocol: 'v1', type: 'shell.exec' }), false);
  assert.equal(isRequestEnvelope({ id: 'x'.repeat(200), protocol: 'v1', type: 'ping' }), false);
});

test('response, stream event, and chunk guards distinguish envelope shapes', () => {
  const okRes = makeResponse('r1', { ok: true });
  const errRes = makeErrorResponse('r2', makeError('ORIGIN_DENIED', 'denied'));
  const evt = { id: 'r3', kind: 'event', event: { type: 'delta', text: 'hello' } };
  const chunk = { id: 'r4', kind: 'chunk', seq: 0, total: 2, chunk: 'abc', isFinal: false };

  assert.equal(isResponseEnvelope(okRes), true);
  assert.equal(isResponseEnvelope(errRes), true);
  assert.equal(isResponseEnvelope(evt), false);
  assert.equal(isResponseEnvelope(chunk), false);

  assert.equal(isStreamEventEnvelope(evt), true);
  assert.equal(isStreamEventEnvelope(chunk), false);

  assert.equal(isChunkEnvelope(chunk), true);
  assert.equal(isChunkEnvelope({ ...chunk, seq: 2 }), false);
  assert.equal(isChunkEnvelope({ ...chunk, total: 0 }), false);
  assert.equal(isChunkEnvelope({ ...chunk, seq: -1 }), false);
});

test('window message guard enforces channel, protocol, and direction', () => {
  const msg = {
    channel: WINDOW_CHANNEL,
    direction: 'page-to-ext',
    protocol: PROTOCOL_VERSION,
    message: makeRequest('r1', 'detect'),
  };
  assert.equal(isWindowMessage(msg), true);
  assert.equal(isWindowMessage(msg, 'page-to-ext'), true);
  assert.equal(isWindowMessage(msg, 'ext-to-page'), false);
  assert.equal(isWindowMessage({ ...msg, channel: 'evil' }), false);
  assert.equal(isWindowMessage({ ...msg, protocol: 'v0' }), false);
});

test('exported JSON Schemas cover core protocol objects', () => {
  assert.equal(SCHEMAS.requestEnvelope.properties.protocol.const, 'v1');
  assert.ok(SCHEMAS.skillBundle.required.includes('sha256'));
  assert.ok(SCHEMAS.mcpServerSpec.properties.transport.enum.includes('stdio'));
  assert.equal(SCHEMAS.requestEnvelope.additionalProperties, false);
});

test('Claude Code Phase 2 & 3 protocol types work with request and stream guards', () => {
  const reqPayload: ChatRequest = {
    agentId: 'claude',
    prompt: 'Review staged diff',
    claude: {
      permissionModeOverride: 'plan',
      allowedTools: ['Read', 'Bash(git diff *)'],
      maxTurns: 5,
      maxBudgetUsd: 0.5,
      effort: 'medium',
      settingSources: ['project', 'local'],
      forkSession: true,
    },
  };
  assert.equal(isRequestEnvelope(makeRequest('c1', 'chat.stream', reqPayload)), true);

  const initEvt = {
    id: 'c1',
    kind: 'event',
    event: { type: 'init', model: 'claude-sonnet-4-5', tools: ['Read', 'Bash'], agents: ['reviewer'] },
  };
  const thinkingEvt = { id: 'c1', kind: 'event', event: { type: 'thinking', text: 'Checking diff...' } };
  const resultEvt = {
    id: 'c1',
    kind: 'event',
    event: {
      type: 'result_meta',
      totalCostUsd: 0.04,
      numTurns: 2,
      usage: { inputTokens: 1200, outputTokens: 350 },
      isError: false,
    },
  };
  assert.equal(isStreamEventEnvelope(initEvt), true);
  assert.equal(isStreamEventEnvelope(thinkingEvt), true);
  assert.equal(isStreamEventEnvelope(resultEvt), true);

  const pack: ClaudeConfigPack = {
    settingsScope: 'project',
    settings: {
      permissions: { allow: ['Read'], deny: ['Bash(rm -rf *)'] },
      hooks: {
        PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint' }] }],
      },
    },
    subagents: [{ name: 'reviewer', description: 'Code reviewer', prompt: 'Review carefully.' }],
    rules: [{ id: 'testing', content: 'Always add tests.', paths: ['src/**/*.ts'] }],
    memory: [{ content: 'Use ESM imports.', sectionId: 'agentlink', target: 'CLAUDE.md' }],
    outputStyles: [{ name: 'concise', description: 'Brief replies', prompt: 'Keep answers short.' }],
  };
  assert.equal(pack.subagents?.[0]?.name, 'reviewer');
});
