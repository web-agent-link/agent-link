import test from 'node:test';
import assert from 'node:assert/strict';
import type { OpenCodeConfigPack } from '@web-agent-link/protocol';
import {
  buildOpenCodeCopyPrompt,
  buildOpenCodeExportPlan,
  downloadOpenCodePackZip,
  previewOpenCodeAgent,
  previewOpenCodeCommand,
  previewOpenCodeConfig,
  previewOpenCodeMcp,
  saveOpenCodePackToDirectory,
  type DirectoryHandleLike,
  type FileHandleLike,
} from '../src/index.js';

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string | Uint8Array>(Object.entries(initial));
  const dec = new TextDecoder();

  function makeDir(prefix: string): DirectoryHandleLike {
    return {
      async getDirectoryHandle(name: string) {
        return makeDir(prefix ? `${prefix}/${name}` : name);
      },
      async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
        const full = prefix ? `${prefix}/${name}` : name;
        if (!files.has(full) && !options?.create) throw new Error(`Not found: ${full}`);
        return {
          async getFile() {
            const val = files.get(full);
            return { async text() { return typeof val === 'string' ? val : val ? dec.decode(val) : ''; } };
          },
          async createWritable() {
            return {
              async write(data: Uint8Array | string) { files.set(full, data); },
              async close() {},
            };
          },
        };
      },
    };
  }

  return { root: makeDir(''), files };
}

const samplePack: OpenCodeConfigPack = {
  configScope: 'project',
  config: {
    $schema: 'https://opencode.ai/config.json',
    model: 'anthropic/claude-sonnet-4-5',
  },
  agents: [{ name: 'reviewer', description: 'Reviewer', prompt: 'Check bugs.' }],
  commands: [{ name: 'team/review', description: 'Team review', template: 'Review $ARGUMENTS' }],
  instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
  mcpServers: [
    {
      name: 'docs',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      scope: 'project',
      headers: { Authorization: 'Bearer {env:DOCS_TOKEN}' },
      opencode: { oauth: false },
    },
  ],
  skills: [
    {
      id: 'audit',
      version: '1.0.0',
      scope: 'project',
      wasmTools: [],
      sha256: '0'.repeat(64),
      files: [
        { path: 'SKILL.md', mime: 'text/markdown', contentBase64: b64('---\nname: audit\ndescription: Audit\n---\nBody') },
        { path: 'run.sh', mime: 'text/x-shellscript', contentBase64: b64('#!/bin/sh\necho ok') },
      ],
    },
  ],
};

test('OpenCode preview helpers validate and compile config, agent, command, and MCP', () => {
  const cfg = previewOpenCodeConfig(samplePack.config!, 'local');
  assert.equal(cfg.path, '.opencode/opencode.jsonc');
  assert.equal(cfg.validation.valid, true);

  const agent = previewOpenCodeAgent(samplePack.agents![0]!);
  assert.equal(agent.path, '.opencode/agents/reviewer.md');
  assert.equal(agent.validation.valid, true);

  const cmd = previewOpenCodeCommand(samplePack.commands![0]!);
  assert.equal(cmd.path, '.opencode/commands/team/review.md');
  assert.equal(cmd.validation.valid, true);

  const mcp = previewOpenCodeMcp(samplePack.mcpServers![0]!);
  assert.equal(mcp.validation.valid, true);
  assert.equal(mcp.entry.oauth, false);
});

test('buildOpenCodeExportPlan, downloadOpenCodePackZip, and buildOpenCodeCopyPrompt handle full packs', () => {
  const plan = buildOpenCodeExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('opencode.jsonc'));
  assert.ok(paths.includes('.opencode/agents/reviewer.md'));
  assert.ok(paths.includes('.opencode/commands/team/review.md'));
  assert.ok(paths.includes('AGENTS.md'));
  assert.ok(paths.includes('.opencode/skills/audit/SKILL.md'));
  assert.ok(paths.includes('.opencode/skills/audit/run.sh'));
  assert.ok(paths.includes('AGENTLINK-README.md'));
  assert.equal(plan.find((e) => e.relativePath.endsWith('run.sh'))?.isScript, true);

  const zipBytes = downloadOpenCodePackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildOpenCodeCopyPrompt(samplePack, 'OpenCode setup:');
  assert.ok(prompt.includes('## OpenCode Config (opencode.jsonc)'));
  assert.ok(prompt.includes('## Agent: reviewer'));
  assert.ok(prompt.includes('## Command: team/review'));
  assert.ok(prompt.includes('## Skill: audit'));
});

test('saveOpenCodePackToDirectory merges existing JSONC config and AGENTS.md and quarantines scripts', async () => {
  const fs = createMemoryFs({
    'opencode.jsonc': '{\n  // existing comment\n  "keep": true,\n}\n',
    'AGENTS.md': '# Repo\n\nKeep me.\n',
  });

  const res = await saveOpenCodePackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('opencode.jsonc'));
  assert.ok(res.written.includes('AGENTS.md'));
  assert.ok(res.quarantined.includes('.opencode/skills/audit/run.sh'));

  const mergedCfg = JSON.parse(fs.files.get('opencode.jsonc') as string) as {
    keep: boolean;
    mcp: { servers: Record<string, unknown> };
  };
  assert.equal(mergedCfg.keep, true);
  assert.ok(mergedCfg.mcp.servers.docs);

  const mergedAgents = fs.files.get('AGENTS.md') as string;
  assert.ok(mergedAgents.includes('# Repo'));
  assert.ok(mergedAgents.includes('agentlink:start:agentlink'));
});
