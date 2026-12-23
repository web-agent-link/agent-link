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
  isInternalOnlyRequestType,
  INTERNAL_ONLY_REQUEST_TYPES,
  SCHEMAS,
  type ChatRequest,
  type ClaudeConfigPack,
  type CodexConfigPack,
  type CopilotConfigPack,
  type OpenCodeConfigPack,
  type GeminiConfigPack,
  type AgyConfigPack,
  type CursorConfigPack,
  type KiroConfigPack,
  type GrokConfigPack,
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

test('Codex protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'codex',
    prompt: 'Analyze repo',
    codex: {
      profile: 'ci',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      outputSchema: './schema.json',
      images: ['./screen.png'],
      addDirs: ['../shared'],
      resumeLast: false,
    },
  };
  assert.equal(isRequestEnvelope(makeRequest('cx1', 'chat.stream', reqPayload)), true);

  const pack: CodexConfigPack = {
    configScope: 'profile',
    profileName: 'ci',
    config: {
      model: 'gpt-5-codex',
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
    },
    agentsMd: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Run npm test.' }],
    execRules: [{ id: 'safe-git', content: 'prefix_rule(pattern=["git", "status"], decision="allow")' }],
    mcpServers: [
      {
        name: 'prod-api',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        scope: 'project',
        codex: {
          bearerTokenEnvVar: 'PROD_API_TOKEN',
          startupTimeoutSec: 30,
          toolTimeoutSec: 120,
          enabledTools: ['search', 'delete'],
          disabledTools: ['delete'],
          defaultToolsApprovalMode: 'writes',
        },
      },
    ],
  };
  assert.equal(pack.profileName, 'ci');
  assert.equal(pack.mcpServers?.[0]?.codex?.bearerTokenEnvVar, 'PROD_API_TOKEN');
});

test('Copilot protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'copilot',
    prompt: 'Review PR',
    copilot: {
      agent: 'security-reviewer',
      allowTools: ['shell(git diff *)'],
      denyTools: ['shell(rm *)'],
      outputFormat: 'json',
    },
  };
  assert.equal(isRequestEnvelope(makeRequest('cp1', 'chat.stream', reqPayload)), true);

  const pack: CopilotConfigPack = {
    mcpScope: 'github',
    instructions: [{ target: '.github/copilot-instructions.md', sectionId: 'agentlink', content: 'Use TypeScript.' }],
    customAgents: [{ name: 'security-reviewer', description: 'Security audit', prompt: 'Look for vulnerabilities.' }],
    hooks: [{ event: 'preToolUse', command: './scripts/guard.sh', timeout: 10 }],
    mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
  };
  assert.equal(pack.customAgents?.[0]?.name, 'security-reviewer');
});

test('OpenCode protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'opencode',
    prompt: 'Analyze PR',
    opencode: {
      format: 'json',
      agent: 'build',
      continueLast: false,
      files: ['src/index.ts'],
      standalone: true,
    },
  };
  assert.equal(isRequestEnvelope(makeRequest('oc1', 'chat.stream', reqPayload)), true);

  const pack: OpenCodeConfigPack = {
    configScope: 'project',
    config: {
      $schema: 'https://opencode.ai/config.json',
      model: 'anthropic/claude-sonnet-4-5',
      permissions: [{ action: 'bash', resource: 'git status', effect: 'allow' }],
    },
    agents: [{ name: 'reviewer', description: 'Reviewer', prompt: 'Check edge cases.' }],
    commands: [{ name: 'team/review', description: 'Team review', template: 'Review $ARGUMENTS' }],
    instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
    mcpServers: [
      {
        name: 'remote-api',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        scope: 'project',
        headers: { Authorization: 'Bearer {env:REMOTE_API_KEY}' },
        opencode: { oauth: false, timeout: { startup: 30000, catalog: 60000 } },
      },
    ],
  };
  assert.equal(pack.commands?.[0]?.name, 'team/review');
});

test('Gemini protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'gemini',
    prompt: 'Summarize changes',
    gemini: {
      approvalMode: 'plan',
      outputFormat: 'stream-json',
      sandbox: true,
      includeDirectories: ['../shared'],
    },
  };
  assert.equal(isRequestEnvelope(makeRequest('gm1', 'chat.stream', reqPayload)), true);

  const pack: GeminiConfigPack = {
    settingsScope: 'project',
    settings: {
      model: 'gemini-2.5-pro',
      approvalMode: 'default',
      excludeTools: ['run_shell_command(rm *)'],
      hooks: {
        BeforeTool: [{ matcher: 'write_file', hooks: [{ name: 'guard', type: 'command', command: './guard.sh' }] }],
      },
    },
    commands: [{ name: 'changelog', description: 'Update changelog', prompt: 'Update for: {{args}}' }],
    memory: [{ target: 'GEMINI.md', sectionId: 'agentlink', content: 'Use ESM.' }],
    subagents: [{ name: 'researcher', description: 'Code search', prompt: 'Find usages.' }],
    extensionManifest: { name: 'my-ext', version: '1.0.0', contextFileName: 'GEMINI.md' },
  };
  assert.equal(pack.commands?.[0]?.name, 'changelog');
});

test('agy protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'agy',
    prompt: 'List routes',
    agy: { outputFormat: 'json' },
  };
  assert.equal(isRequestEnvelope(makeRequest('ag1', 'chat.stream', reqPayload)), true);

  const pack: AgyConfigPack = {
    mcpScope: 'project',
    rules: [{ id: 'style', content: 'Use Zod for validation.' }],
    memory: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
    mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
  };
  assert.equal(pack.rules?.[0]?.id, 'style');
});

test('Cursor protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'cursor',
    prompt: 'Refactor auth',
    cursor: { outputFormat: 'stream-json', streamPartialOutput: true, continueLast: false },
  };
  assert.equal(isRequestEnvelope(makeRequest('cu1', 'chat.stream', reqPayload)), true);

  const pack: CursorConfigPack = {
    mcpScope: 'project',
    rules: [{ id: 'ts-rules', description: 'TS standards', globs: ['**/*.ts'], alwaysApply: false, content: 'Use strict mode.' }],
    instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Run tests.' }],
    mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
  };
  assert.equal(pack.rules?.[0]?.id, 'ts-rules');
});

test('Kiro protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'kiro',
    prompt: 'Refactor auth',
    kiro: { agent: 'reviewer', trustTools: ['fs_read'], sandbox: true, outputFormat: 'stream-json', requireMcpStartup: true },
  };
  assert.equal(isRequestEnvelope(makeRequest('kr1', 'chat.stream', reqPayload)), true);

  const pack: KiroConfigPack = {
    agents: [{ name: 'reviewer', description: 'Reviewer', prompt: 'Review carefully.' }],
    steering: [{ id: 'conventions', sectionId: 'agentlink', content: 'Use strict TS.' }],
    hooks: [{ id: 'lint', version: 'v1', hooks: [{ name: 'Lint', trigger: 'PostFileSave', action: { type: 'command', command: 'npm run lint' } }] }],
    mcpServers: [{ name: 'unleash', transport: 'stdio', command: 'npx', args: ['-y', '@unleash/mcp@latest'], scope: 'project', autoApprove: ['get_flag_state'] }],
  };
  assert.equal(pack.agents?.[0]?.name, 'reviewer');
});

test('Grok Build protocol types work with ChatRequest and config pack', () => {
  const reqPayload: ChatRequest = {
    agentId: 'grok',
    prompt: 'Review PR',
    grok: { outputFormat: 'streaming-json', worktree: 'pr-42', sandbox: 'read-only', deny: ['Bash(rm -rf *)'], maxTurns: 5 },
  };
  assert.equal(isRequestEnvelope(makeRequest('gk1', 'chat.stream', reqPayload)), true);

  const pack: GrokConfigPack = {
    config: { model: 'grok-code-fast', sandbox: 'read-only' },
    hooks: [{ id: 'safety', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh', timeout: 10 }] }] } }],
    instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
    mcpServers: [{ name: 'fs', transport: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'], scope: 'project', startupTimeoutSec: 30 }],
  };
  assert.equal(pack.hooks?.[0]?.id, 'safety');
});

test('cache and vault protocol envelopes validate and mark vault ops internal-only', () => {
  const schemaTypes = new Set<string>(SCHEMAS.requestEnvelope.properties.type.enum);

  for (const op of ['cache.get', 'cache.set', 'cache.delete', 'cache.clear'] as const) {
    assert.equal(isRequestEnvelope(makeRequest(`req_${op}`, op, { key: 'k' })), true);
    assert.equal(isInternalOnlyRequestType(op), false);
    assert.equal(schemaTypes.has(op), true, `schema missing ${op}`);
  }

  for (const op of ['vault.wrapKey', 'vault.unwrapKey'] as const) {
    assert.equal(isRequestEnvelope(makeRequest(`req_${op}`, op, { origin: 'https://a.example', keyBase64: 'AA==' })), true);
    assert.equal(isInternalOnlyRequestType(op), true);
    assert.equal(INTERNAL_ONLY_REQUEST_TYPES.has(op), true);
    assert.equal(schemaTypes.has(op), true, `schema missing ${op}`);
  }
});
