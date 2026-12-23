import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileCursorMcpJson,
  compileCursorRuleMdc,
  getCursorMcpConfigPath,
  getCursorRulePath,
  mergeCursorInstructions,
  mergeCursorMcpJson,
  parseCursorRuleMdc,
  removeCursorInstructionsSection,
  scanCursorRunOptions,
  validateCursorMcpSpec,
  validateCursorRule,
} from '../src/index.js';

test('Cursor MCP path helpers, compile, merge, and run-option scanner', () => {
  assert.equal(getCursorMcpConfigPath('project'), '.cursor/mcp.json');
  assert.equal(getCursorMcpConfigPath('global'), '~/.cursor/mcp.json');

  const spec = { name: 'docs', transport: 'http' as const, url: 'https://docs.example.com/mcp', scope: 'project' as const };
  assert.equal(validateCursorMcpSpec(spec).valid, true);
  assert.ok(compileCursorMcpJson([spec]).includes('"docs"'));

  const merged = JSON.parse(
    mergeCursorMcpJson(JSON.stringify({ mcpServers: { old: { type: 'http', url: 'https://old.test' } } }), [spec]),
  ) as { mcpServers: Record<string, unknown> };
  assert.ok(merged.mcpServers.old);
  assert.ok(merged.mcpServers.docs);

  assert.ok(scanCursorRunOptions({ approveMcps: true }).some((f) => f.severity === 'warning'));
});

test('Cursor .mdc rule round-trip, secret scanning, and AGENTS.md managed sections', () => {
  assert.equal(getCursorRulePath('ts-rules'), '.cursor/rules/ts-rules.mdc');

  const spec = {
    id: 'ts-rules',
    description: 'TypeScript conventions',
    globs: ['**/*.ts', '**/*.tsx'],
    alwaysApply: false,
    content: 'Use strict TypeScript.',
  };
  assert.equal(validateCursorRule(spec).valid, true);
  const mdc = compileCursorRuleMdc(spec);
  assert.deepEqual(parseCursorRuleMdc('ts-rules', mdc).rule, spec);

  const risky = validateCursorRule({ id: 'bad', content: 'AKIAIOSFODNN7EXAMPLE' });
  assert.ok(risky.findings.some((f) => f.severity === 'high'));

  const withSec = mergeCursorInstructions('# Guide\n', { sectionId: 'agentlink', content: 'Run tests.' });
  const updated = mergeCursorInstructions(withSec, { sectionId: 'agentlink', content: 'Run lint and tests.' });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  const removed = removeCursorInstructionsSection(updated, 'agentlink');
  assert.ok(removed.includes('# Guide'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));
});
