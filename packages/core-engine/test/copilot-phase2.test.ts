import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileCopilotCustomAgentMarkdown,
  getCopilotAgentPath,
  getCopilotInstructionsPath,
  mergeCopilotInstructions,
  parseCopilotCustomAgentMarkdown,
  removeCopilotInstructionsSection,
  validateCopilotCustomAgent,
} from '../src/index.js';

test('Copilot custom agent paths and markdown round-trip', () => {
  assert.equal(getCopilotAgentPath('reviewer'), '.github/agents/reviewer.agent.md');
  assert.equal(getCopilotAgentPath('reviewer', 'global'), '~/.copilot/agents/reviewer.agent.md');

  const spec = {
    name: 'reviewer',
    description: 'Security and quality reviewer',
    prompt: 'Inspect diffs for edge cases.',
    tools: ['read', 'search'],
    model: 'claude-sonnet-4-5',
  };
  assert.equal(validateCopilotCustomAgent(spec).valid, true);

  const md = compileCopilotCustomAgentMarkdown(spec);
  const parsed = parseCopilotCustomAgentMarkdown(md);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.agent, spec);
});

test('Copilot instructions managed section merge and remove', () => {
  assert.equal(getCopilotInstructionsPath(), '.github/copilot-instructions.md');
  assert.equal(getCopilotInstructionsPath('AGENTS.md'), 'AGENTS.md');

  const initial = '# Copilot Guide\n\nKeep code concise.\n';
  const withSec = mergeCopilotInstructions(initial, { sectionId: 'agentlink', content: 'Prefer ESM.' });
  assert.ok(withSec.includes('# Copilot Guide'));
  assert.ok(withSec.includes('<!-- agentlink:start:agentlink -->'));

  const updated = mergeCopilotInstructions(withSec, { sectionId: 'agentlink', content: 'Prefer ESM and strict TS.' });
  assert.equal(updated.match(/agentlink:start:agentlink/g)?.length, 1);
  assert.ok(updated.includes('Prefer ESM and strict TS.'));

  const removed = removeCopilotInstructionsSection(updated, 'agentlink');
  assert.ok(removed.includes('# Copilot Guide'));
  assert.ok(!removed.includes('agentlink:start:agentlink'));
});
