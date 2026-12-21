import test from 'node:test';
import assert from 'node:assert/strict';
import type { McpServerSpec } from '@web-agent-link/protocol';
import {
  compileMcpForAgent,
  isEnvPlaceholder,
  mergeMcpConfig,
  removeMcpFromConfig,
  validateMcpSpec,
} from '../src/index.js';

const httpSpec: McpServerSpec = {
  name: 'quant-readonly',
  transport: 'http',
  url: 'https://term.local/mcp',
  headers: { Authorization: 'Bearer ${env:QUANT_TOKEN}' },
  scope: 'session',
};

test('validateMcpSpec enforces https/loopback, flags stdio, and checks env placeholders', () => {
  assert.equal(isEnvPlaceholder('${env:QUANT_TOKEN}'), true);
  assert.equal(isEnvPlaceholder('Bearer ${env:QUANT_TOKEN}'), true);
  assert.equal(isEnvPlaceholder('Bearer secret-literal-123456'), false);

  const ok = validateMcpSpec(httpSpec);
  assert.equal(ok.valid, true);
  assert.ok(ok.findings.some((f) => f.severity === 'info' && f.reason.includes('placeholder')));

  const rawHeader = validateMcpSpec({
    ...httpSpec,
    headers: { Authorization: 'Bearer hardcoded-secret-value-12345' },
  });
  assert.equal(rawHeader.valid, true);
  assert.ok(rawHeader.findings.some((f) => f.severity === 'high' && f.reason.includes('raw secret')));

  assert.equal(validateMcpSpec({ ...httpSpec, url: 'http://127.0.0.1:8080/mcp' }).valid, true);
  assert.equal(validateMcpSpec({ ...httpSpec, url: 'http://example.com/mcp' }).valid, false);
  assert.equal(validateMcpSpec({ ...httpSpec, name: 'bad name!' }).valid, false);

  const stdio = validateMcpSpec({ name: 'sh', transport: 'stdio', command: 'bash', scope: 'session' });
  assert.equal(stdio.valid, true);
  assert.ok(stdio.findings.some((f) => f.severity === 'high' && f.reason.includes('stdio')));
});

test('compileMcpForAgent matches exact snapshot structure for all 5 agents', () => {
  const claude = compileMcpForAgent(httpSpec, 'claude');
  assert.equal(claude.format, 'json');
  assert.equal(claude.projectPath, '.mcp.json');
  assert.equal(claude.globalPath, '~/.claude.json');
  assert.deepEqual(JSON.parse(claude.content), {
    mcpServers: {
      'quant-readonly': {
        type: 'http',
        url: 'https://term.local/mcp',
        headers: { Authorization: 'Bearer ${env:QUANT_TOKEN}' },
      },
    },
  });

  const copilot = compileMcpForAgent(httpSpec, 'copilot');
  assert.equal(copilot.projectPath, '.copilot/mcp-config.json');
  assert.equal(copilot.globalPath, '~/.copilot/mcp-config.json');
  assert.equal(copilot.rootKey, 'mcpServers');
  assert.equal(JSON.parse(copilot.content).mcpServers['quant-readonly'].type, 'http');

  const gemini = compileMcpForAgent(httpSpec, 'gemini');
  assert.equal(gemini.projectPath, '.gemini/settings.json');
  assert.equal(gemini.globalPath, '~/.gemini/settings.json');
  assert.equal(gemini.rootKey, 'mcpServers');
  assert.equal(JSON.parse(gemini.content).mcpServers['quant-readonly'].url, httpSpec.url);

  const opencode = compileMcpForAgent(httpSpec, 'opencode');
  assert.equal(opencode.projectPath, 'opencode.json');
  assert.equal(opencode.globalPath, '~/.config/opencode/opencode.json');
  assert.equal(opencode.rootKey, 'mcp');
  assert.deepEqual(JSON.parse(opencode.content), {
    mcp: {
      'quant-readonly': {
        type: 'remote',
        url: 'https://term.local/mcp',
        headers: { Authorization: 'Bearer ${env:QUANT_TOKEN}' },
      },
    },
  });

  const codex = compileMcpForAgent(httpSpec, 'codex');
  assert.equal(codex.format, 'toml');
  assert.equal(codex.projectPath, '.codex/config.toml');
  assert.equal(codex.globalPath, '~/.codex/config.toml');
  assert.equal(
    codex.content,
    [
      '[mcp_servers.quant-readonly]',
      'url = "https://term.local/mcp"',
      '',
      '[mcp_servers.quant-readonly.http_headers]',
      'Authorization = "Bearer ${env:QUANT_TOKEN}"',
      '',
    ].join('\n'),
  );
});

test('mergeMcpConfig and removeMcpFromConfig preserve unrelated keys in JSON and TOML', () => {
  // JSON merge & remove (Claude / OpenCode)
  const existingJson = JSON.stringify({
    theme: 'dark',
    mcpServers: {
      existing: { type: 'http', url: 'https://keep.me/mcp' },
    },
  });
  const mergedJson = mergeMcpConfig(existingJson, httpSpec, 'claude');
  const parsedMerged = JSON.parse(mergedJson);
  assert.equal(parsedMerged.theme, 'dark');
  assert.equal(parsedMerged.mcpServers.existing.url, 'https://keep.me/mcp');
  assert.equal(parsedMerged.mcpServers['quant-readonly'].url, 'https://term.local/mcp');

  const removedJson = removeMcpFromConfig(mergedJson, 'quant-readonly', 'claude');
  const parsedRemoved = JSON.parse(removedJson);
  assert.equal(parsedRemoved.theme, 'dark');
  assert.equal(parsedRemoved.mcpServers.existing.url, 'https://keep.me/mcp');
  assert.equal(parsedRemoved.mcpServers['quant-readonly'], undefined);

  // TOML merge & remove (Codex)
  const existingToml = [
    'model = "o3"',
    '',
    '[mcp_servers.keep_me]',
    'url = "https://keep.me/mcp"',
    '',
    '[features]',
    'multi_agent = true',
    '',
  ].join('\n');

  const mergedToml = mergeMcpConfig(existingToml, httpSpec, 'codex');
  assert.match(mergedToml, /model = "o3"/);
  assert.match(mergedToml, /\[mcp_servers\.keep_me\]/);
  assert.match(mergedToml, /\[features\]/);
  assert.match(mergedToml, /\[mcp_servers\.quant-readonly\]/);
  assert.match(mergedToml, /\[mcp_servers\.quant-readonly\.http_headers\]/);

  const removedToml = removeMcpFromConfig(mergedToml, 'quant-readonly', 'codex');
  assert.match(removedToml, /model = "o3"/);
  assert.match(removedToml, /\[mcp_servers\.keep_me\]/);
  assert.match(removedToml, /\[features\]/);
  assert.doesNotMatch(removedToml, /quant-readonly/);
});
