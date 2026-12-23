import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileGeminiCommandToml,
  compileGeminiExtensionManifest,
  compileGeminiSubagentMarkdown,
  getGeminiCommandPath,
  getGeminiSettingsPath,
  getGeminiSubagentPath,
  mergeGeminiMemory,
  mergeGeminiSettings,
  parseGeminiCommandToml,
  parseGeminiSubagentMarkdown,
  removeGeminiMemorySection,
  validateGeminiExtensionManifest,
  validateGeminiSettings,
} from '../src/index.js';

test('Gemini settings validation and non-destructive merge', () => {
  assert.equal(getGeminiSettingsPath('project'), '.gemini/settings.json');
  assert.equal(getGeminiSettingsPath('global'), '~/.gemini/settings.json');

  const valid = validateGeminiSettings({
    model: 'gemini-2.5-pro',
    approvalMode: 'plan',
    sandbox: true,
    excludeTools: ['rm'],
    hooks: {
      BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: './guard.sh' }] }],
    },
  });
  assert.equal(valid.valid, true);

  const existing = JSON.stringify({ keep: true, excludeTools: ['curl'] });
  const merged = JSON.parse(
    mergeGeminiSettings(existing, {
      model: 'gemini-2.5-pro',
      excludeTools: ['curl', 'rm'],
      mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
    }),
  ) as { keep: boolean; excludeTools: string[]; mcpServers: Record<string, unknown> };
  assert.equal(merged.keep, true);
  assert.deepEqual(merged.excludeTools, ['curl', 'rm']);
  assert.ok(merged.mcpServers.docs);
});

test('Gemini TOML commands, GEMINI.md sections, subagents, and extension manifest round-trips', () => {
  assert.equal(getGeminiCommandPath('changelog'), '.gemini/commands/changelog.toml');
  const cmd = { name: 'changelog', description: 'Update changelog', prompt: 'Update for: {{args}}' };
  const toml = compileGeminiCommandToml(cmd);
  assert.deepEqual(parseGeminiCommandToml('changelog', toml).command, cmd);

  const mem = mergeGeminiMemory('# Notes\n\nKeep me.\n', { sectionId: 'agentlink', content: 'Use ESM.' });
  const mem2 = mergeGeminiMemory(mem, { sectionId: 'agentlink', content: 'Use ESM and strict TS.' });
  assert.equal(mem2.match(/agentlink:start:agentlink/g)?.length, 1);
  const memRemoved = removeGeminiMemorySection(mem2, 'agentlink');
  assert.ok(memRemoved.includes('# Notes'));
  assert.ok(!memRemoved.includes('agentlink:start:agentlink'));

  assert.equal(getGeminiSubagentPath('researcher'), '.gemini/agents/researcher.md');
  const agent = { name: 'researcher', description: 'Search code', prompt: 'Find usages.', tools: ['grep'] };
  const md = compileGeminiSubagentMarkdown(agent);
  assert.deepEqual(parseGeminiSubagentMarkdown(md).subagent, agent);

  const manifest = { name: 'my-ext', version: '1.0.0', contextFileName: 'GEMINI.md' };
  assert.equal(validateGeminiExtensionManifest(manifest).valid, true);
  assert.ok(compileGeminiExtensionManifest(manifest).includes('"contextFileName": "GEMINI.md"'));
});
