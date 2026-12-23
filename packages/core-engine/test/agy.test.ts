import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileAgyMcpJson,
  compileAgyRuleMarkdown,
  getAgyMcpConfigPath,
  getAgyRulePath,
  mergeAgyMcpJson,
  mergeAgyMemory,
  removeAgyMemorySection,
  stripAgyJsoncComments,
  validateAgyMcpSpec,
  validateAgyRule,
} from '../src/index.js';

test('agy MCP path helpers, BOM/JSONC tolerance, and non-destructive merge', () => {
  assert.equal(getAgyMcpConfigPath('project'), '.agents/mcp_config.json');
  assert.equal(getAgyMcpConfigPath('global'), '~/.gemini/config/mcp_config.json');

  const jsonc = '\uFEFF{\n  // comment\n  "keep": true,\n  "mcpServers": { "old": { "type": "http", "url": "https://old.test", }, },\n}\n';
  const stripped = JSON.parse(stripAgyJsoncComments(jsonc)) as { keep: boolean; mcpServers: Record<string, unknown> };
  assert.equal(stripped.keep, true);
  assert.ok(stripped.mcpServers.old);

  const spec = { name: 'docs', transport: 'http' as const, url: 'https://docs.example.com/mcp', scope: 'project' as const };
  assert.equal(validateAgyMcpSpec(spec).valid, true);
  assert.ok(compileAgyMcpJson([spec]).includes('"docs"'));

  const merged = JSON.parse(mergeAgyMcpJson(jsonc, [spec])) as { keep: boolean; mcpServers: Record<string, unknown> };
  assert.equal(merged.keep, true);
  assert.ok(merged.mcpServers.old);
  assert.ok(merged.mcpServers.docs);
});

test('agy rules validation, secret scanning, and managed memory merge/remove', () => {
  assert.equal(getAgyRulePath('style'), '.agents/rules/style.md');
  assert.equal(getAgyRulePath('style', 'global'), '~/.gemini/rules/style.md');

  const valid = validateAgyRule({ id: 'style', content: 'Use Zod for validation.' });
  assert.equal(valid.valid, true);
  assert.equal(compileAgyRuleMarkdown({ id: 'style', content: 'Use Zod.' }), 'Use Zod.\n');

  const secret = validateAgyRule({ id: 'bad', content: 'Use key AKIAIOSFODNN7EXAMPLE' });
  assert.ok(secret.findings.some((f) => f.severity === 'high'));

  const withSec = mergeAgyMemory('# Notes\n\nKeep me.\n', { sectionId: 'agentlink', content: 'Use ESM.' });
  const updated = mergeAgyMemory(withSec, { sectionId: 'agentlink', content: 'Use ESM and strict TS.' });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  const removed = removeAgyMemorySection(updated, 'agentlink');
  assert.ok(removed.includes('# Notes'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));
});
