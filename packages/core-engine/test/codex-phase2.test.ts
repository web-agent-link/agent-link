import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileCodexConfigToml,
  compileCodexExecRule,
  getCodexConfigPath,
  getCodexExecRulePath,
  mergeCodexAgentsMd,
  mergeCodexConfigToml,
  removeCodexAgentsMdSection,
  validateCodexConfig,
  validateCodexExecRule,
} from '../src/index.js';

test('Codex config paths, validation, compile, and non-destructive merge', () => {
  assert.equal(getCodexConfigPath('project'), '.codex/config.toml');
  assert.equal(getCodexConfigPath('global'), '~/.codex/config.toml');
  assert.equal(getCodexConfigPath('profile', 'ci'), '~/.codex/ci.config.toml');
  assert.throws(() => getCodexConfigPath('profile'), /Invalid or missing/);

  const valid = validateCodexConfig({
    model: 'gpt-5-codex',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'on-request',
    permissions: { build: { extends: ':workspace', networkAccess: false, writableRoots: ['./dist'] } },
  });
  assert.equal(valid.valid, true);

  const invalid = validateCodexConfig({
    sandboxMode: 'workspace-write',
    defaultPermissions: 'build',
    extraToml: '[profiles.old]\nmodel = "gpt-5"\n',
  });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.errors.length, 2);

  const compiled = compileCodexConfigToml({
    model: 'gpt-5-codex',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'on-request',
    permissions: { build: { extends: ':workspace', writableRoots: ['./dist'] } },
  });
  assert.ok(compiled.includes('sandbox_mode = "workspace-write"'));
  assert.ok(compiled.includes('[permissions.build]'));
  assert.ok(compiled.includes('writable_roots = ["./dist"]'));

  const existing = 'model = "old"\nkeep_me = true\n\n[unrelated]\nfoo = "bar"\n';
  const merged = mergeCodexConfigToml(existing, {
    model: 'gpt-5-codex',
    approvalPolicy: 'on-request',
    mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
  });
  assert.ok(merged.includes('model = "gpt-5-codex"'));
  assert.ok(merged.includes('keep_me = true'));
  assert.ok(merged.includes('approval_policy = "on-request"'));
  assert.ok(merged.includes('[unrelated]'));
  assert.ok(merged.includes('[mcp_servers.docs]'));
});

test('Codex AGENTS.md managed section merge/remove and execpolicy rules', () => {
  assert.equal(getCodexExecRulePath('git'), '.codex/rules/git.rules');
  assert.equal(getCodexExecRulePath('git', 'global'), '~/.codex/rules/git.rules');

  const initial = '# Team Guidelines\n\nKeep PRs small.\n';
  const withSec = mergeCodexAgentsMd(initial, { sectionId: 'agentlink', content: 'Run npm test.' });
  assert.ok(withSec.includes('# Team Guidelines'));
  assert.ok(withSec.includes('<!-- agentlink:start:agentlink -->'));

  const updated = mergeCodexAgentsMd(withSec, { sectionId: 'agentlink', content: 'Run npm test and lint.' });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  assert.ok(updated.includes('Run npm test and lint.'));

  const removed = removeCodexAgentsMdSection(updated, 'agentlink');
  assert.ok(removed.includes('# Team Guidelines'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));

  const rule = { id: 'git-safe', content: 'prefix_rule(pattern=["git", "status"], decision="allow")' };
  assert.equal(validateCodexExecRule(rule).valid, true);
  assert.equal(compileCodexExecRule(rule), `${rule.content}\n`);
});
