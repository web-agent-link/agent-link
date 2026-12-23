import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenCodeAgentMarkdown,
  compileOpenCodeCommandMarkdown,
  getOpenCodeAgentPath,
  getOpenCodeCommandPath,
  getOpenCodeConfigPath,
  mergeOpenCodeConfig,
  mergeOpenCodeInstructions,
  parseOpenCodeAgentMarkdown,
  parseOpenCodeCommandMarkdown,
  removeOpenCodeInstructionsSection,
  stripJsoncComments,
  validateOpenCodeConfig,
} from '../src/index.js';

test('OpenCode JSONC stripping, config paths, validation, and non-destructive merge', () => {
  assert.equal(getOpenCodeConfigPath('project'), 'opencode.jsonc');
  assert.equal(getOpenCodeConfigPath('local'), '.opencode/opencode.jsonc');
  assert.equal(getOpenCodeConfigPath('global'), '~/.config/opencode/opencode.jsonc');

  const jsonc = `{
    // line comment
    "keep": true,
    "url": "https://example.com//not-a-comment",
    "instructions": ["AGENTS.md",], /* trailing comma */
  }`;
  const parsed = JSON.parse(stripJsoncComments(jsonc)) as Record<string, unknown>;
  assert.equal(parsed.keep, true);
  assert.equal(parsed.url, 'https://example.com//not-a-comment');

  const valid = validateOpenCodeConfig({
    model: 'anthropic/claude-sonnet-4-5',
    permissions: [{ action: 'bash', resource: 'git status', effect: 'allow' }],
  });
  assert.equal(valid.valid, true);

  const merged = JSON.parse(
    mergeOpenCodeConfig(jsonc, {
      $schema: 'https://opencode.ai/config.json',
      instructions: ['AGENTS.md', 'docs/RULES.md'],
      mcpServers: [
        { name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project', opencode: { oauth: false } },
      ],
    }),
  ) as { keep: boolean; instructions: string[]; mcp: { servers: Record<string, unknown> } };
  assert.equal(merged.keep, true);
  assert.deepEqual(merged.instructions, ['AGENTS.md', 'docs/RULES.md']);
  assert.ok(merged.mcp.servers.docs);
});

test('OpenCode agent, nested command round-trips, and AGENTS.md managed sections', () => {
  assert.equal(getOpenCodeAgentPath('reviewer'), '.opencode/agents/reviewer.md');
  assert.equal(getOpenCodeAgentPath('reviewer', 'global'), '~/.config/opencode/agents/reviewer.md');

  const agent = { name: 'reviewer', description: 'Code reviewer', prompt: 'Inspect carefully.', model: 'anthropic/claude-sonnet-4-5' };
  const agentMd = compileOpenCodeAgentMarkdown(agent);
  assert.deepEqual(parseOpenCodeAgentMarkdown(agentMd).agent, agent);

  assert.equal(getOpenCodeCommandPath('team/review'), '.opencode/commands/team/review.md');
  assert.throws(() => getOpenCodeCommandPath('../escape'), /Invalid OpenCode command name/);

  const cmd = { name: 'team/review', description: 'Team PR review', agent: 'reviewer', template: 'Review $ARGUMENTS' };
  const cmdMd = compileOpenCodeCommandMarkdown(cmd);
  assert.deepEqual(parseOpenCodeCommandMarkdown('team/review', cmdMd).command, cmd);

  const initial = '# Guide\n\nKeep PRs focused.\n';
  const withSec = mergeOpenCodeInstructions(initial, { sectionId: 'agentlink', content: 'Use ESM.' });
  const updated = mergeOpenCodeInstructions(withSec, { sectionId: 'agentlink', content: 'Use ESM and tests.' });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  assert.ok(updated.includes('Use ESM and tests.'));
  const removed = removeOpenCodeInstructionsSection(updated, 'agentlink');
  assert.ok(removed.includes('# Guide'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));
});
