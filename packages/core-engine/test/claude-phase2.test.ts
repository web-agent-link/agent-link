import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileClaudeInlineAgents,
  compileClaudeOutputStyleMarkdown,
  compileClaudeRuleMarkdown,
  compileClaudeSubagentMarkdown,
  getClaudeOutputStylePath,
  getClaudeRulePath,
  getClaudeSettingsPath,
  getClaudeSubagentPath,
  mergeClaudeMemory,
  mergeClaudeSettings,
  parseClaudeOutputStyleMarkdown,
  parseClaudeSubagentMarkdown,
  removeClaudeMemorySection,
  validateClaudeOutputStyle,
  validateClaudeRule,
  validateClaudeSettings,
  validateClaudeSubagent,
} from '../src/index.js';

test('Claude settings validation and non-destructive merge', () => {
  assert.equal(getClaudeSettingsPath('project'), '.claude/settings.json');
  assert.equal(getClaudeSettingsPath('local'), '.claude/settings.local.json');
  assert.equal(getClaudeSettingsPath('user'), '~/.claude/settings.json');

  const valid = validateClaudeSettings({
    model: 'claude-sonnet-4-5',
    cleanupPeriodDays: 30,
    permissions: { allow: ['Read', 'Bash(git status)'], deny: ['Bash(rm -rf *)'], defaultMode: 'plan' },
    hooks: {
      PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'npm run lint', timeout: 30 }] }],
    },
    env: { API_TOKEN: '${MY_API_TOKEN}' },
  });
  assert.equal(valid.valid, true);
  assert.equal(valid.findings.some((f) => f.severity === 'high'), false);

  const invalid = validateClaudeSettings({
    cleanupPeriodDays: 0,
    permissions: { defaultMode: 'invalid' as never },
    hooks: {
      BadEvent: [{ hooks: [] }],
      PreToolUse: [{ hooks: [{ type: 'command', command: '' }] }],
    } as never,
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.length >= 4);

  const existing = JSON.stringify({
    customKey: 'keep-me',
    env: { EXISTING: '1' },
    permissions: { allow: ['Read', 'Grep'] },
  });
  const merged = JSON.parse(
    mergeClaudeSettings(existing, {
      model: 'claude-sonnet-4-5',
      env: { ADDED: '2' },
      permissions: { allow: ['Grep', 'Edit'], deny: ['Bash(rm *)'] },
      outputStyle: 'concise',
    }),
  ) as Record<string, unknown>;

  assert.equal(merged.customKey, 'keep-me');
  assert.equal(merged.model, 'claude-sonnet-4-5');
  assert.equal(merged.outputStyle, 'concise');
  assert.deepEqual(merged.env, { EXISTING: '1', ADDED: '2' });
  assert.deepEqual(merged.permissions, {
    allow: ['Read', 'Grep', 'Edit'],
    deny: ['Bash(rm *)'],
  });
});

test('Claude subagent compile/parse round-trip and inline --agents output', () => {
  assert.equal(getClaudeSubagentPath('reviewer'), '.claude/agents/reviewer.md');
  assert.equal(getClaudeSubagentPath('reviewer', 'global'), '~/.claude/agents/reviewer.md');

  const spec = {
    name: 'reviewer',
    description: 'Reviews diffs for bugs',
    prompt: 'Focus on correctness and edge cases.',
    tools: ['Read', 'Grep'],
    disallowedTools: ['Write'],
    model: 'sonnet',
    permissionMode: 'plan' as const,
    maxTurns: 4,
    skills: ['diff-review'],
    memory: 'project' as const,
  };
  assert.equal(validateClaudeSubagent(spec).valid, true);

  const md = compileClaudeSubagentMarkdown(spec);
  const parsed = parseClaudeSubagentMarkdown(md);
  assert.deepEqual(parsed.errors, []);
  assert.ok(parsed.subagent);
  assert.equal(parsed.subagent.name, 'reviewer');
  assert.deepEqual(parsed.subagent.tools, ['Read', 'Grep']);
  assert.deepEqual(parsed.subagent.disallowedTools, ['Write']);
  assert.equal(parsed.subagent.maxTurns, 4);
  assert.equal(parsed.subagent.memory, 'project');

  const inline = compileClaudeInlineAgents([spec]);
  assert.deepEqual(inline.reviewer, {
    description: 'Reviews diffs for bugs',
    prompt: 'Focus on correctness and edge cases.',
    tools: ['Read', 'Grep'],
    disallowedTools: ['Write'],
    model: 'sonnet',
  });
});

test('Claude rules compile and managed CLAUDE.md section merge/remove', () => {
  assert.equal(getClaudeRulePath('testing'), '.claude/rules/testing.md');
  assert.equal(getClaudeRulePath('testing', 'global'), '~/.claude/rules/testing.md');

  const rule = { id: 'testing', content: 'Always add unit tests.', paths: ['src/**/*.ts'] };
  assert.equal(validateClaudeRule(rule).valid, true);
  const ruleMd = compileClaudeRuleMarkdown(rule);
  assert.ok(ruleMd.includes('paths:'));
  assert.ok(ruleMd.includes('"src/**/*.ts"'));
  assert.ok(ruleMd.includes('Always add unit tests.'));

  const initial = '# Project Notes\n\nKeep code simple.\n';
  const withSection = mergeClaudeMemory(initial, {
    sectionId: 'agentlink',
    content: 'Use strict ESM imports.',
  });
  assert.ok(withSection.includes('# Project Notes'));
  assert.ok(withSection.includes('<!-- agentlink:start:agentlink -->'));
  assert.ok(withSection.includes('Use strict ESM imports.'));

  const updated = mergeClaudeMemory(withSection, {
    sectionId: 'agentlink',
    content: 'Use strict ESM imports and tests.',
  });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  assert.ok(updated.includes('Use strict ESM imports and tests.'));

  const removed = removeClaudeMemorySection(updated, 'agentlink');
  assert.ok(removed.includes('# Project Notes'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));
});

test('Claude output style compile/parse round-trip', () => {
  assert.equal(getClaudeOutputStylePath('concise'), '.claude/output-styles/concise.md');
  assert.equal(getClaudeOutputStylePath('concise', 'global'), '~/.claude/output-styles/concise.md');

  const spec = {
    name: 'concise',
    description: 'Short, direct responses',
    prompt: 'Answer in bullet points.',
    keepCodingInstructions: true,
  };
  assert.equal(validateClaudeOutputStyle(spec).valid, true);

  const md = compileClaudeOutputStyleMarkdown(spec);
  const parsed = parseClaudeOutputStyleMarkdown(md);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.style, spec);
});
