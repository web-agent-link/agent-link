import test from 'node:test';
import assert from 'node:assert/strict';
import type { CodexConfigPack } from '@web-agent-link/protocol';
import {
  buildCodexCopyPrompt,
  buildCodexExportPlan,
  downloadCodexPackZip,
  previewCodexConfig,
  previewCodexExecRule,
  previewCodexMcp,
  saveCodexPackToDirectory,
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

const samplePack: CodexConfigPack = {
  configScope: 'project',
  config: {
    model: 'gpt-5-codex',
    sandboxMode: 'workspace-write',
    approvalPolicy: 'on-request',
  },
  agentsMd: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Run npm test.' }],
  execRules: [{ id: 'git-safe', content: 'prefix_rule(pattern=["git", "status"], decision="allow")' }],
  mcpServers: [
    {
      name: 'docs',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      scope: 'project',
      codex: { bearerTokenEnvVar: 'DOCS_TOKEN', startupTimeoutSec: 30 },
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
        { path: 'SKILL.md', mime: 'text/markdown', contentBase64: b64('---\nname: audit\ndescription: Audit repo\n---\nBody') },
        { path: 'check.sh', mime: 'text/x-shellscript', contentBase64: b64('#!/bin/sh\necho ok') },
      ],
    },
  ],
};

test('Codex preview helpers validate and compile config, MCP, and execpolicy rules', () => {
  const cfg = previewCodexConfig(samplePack.config!, 'profile', 'ci');
  assert.equal(cfg.path, '~/.codex/ci.config.toml');
  assert.equal(cfg.validation.valid, true);
  assert.ok(cfg.compiled.includes('sandbox_mode = "workspace-write"'));

  const mcp = previewCodexMcp(samplePack.mcpServers![0]!);
  assert.equal(mcp.validation.valid, true);
  assert.ok(mcp.compiled.includes('bearer_token_env_var = "DOCS_TOKEN"'));

  const rule = previewCodexExecRule(samplePack.execRules![0]!);
  assert.equal(rule.path, '.codex/rules/git-safe.rules');
  assert.equal(rule.validation.valid, true);
});

test('buildCodexExportPlan, downloadCodexPackZip, and buildCodexCopyPrompt handle full packs', () => {
  const plan = buildCodexExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('.codex/config.toml'));
  assert.ok(paths.includes('.codex/rules/git-safe.rules'));
  assert.ok(paths.includes('AGENTS.md'));
  assert.ok(paths.includes('.codex/skills/audit/SKILL.md'));
  assert.ok(paths.includes('.codex/skills/audit/check.sh'));
  assert.ok(paths.includes('AGENTLINK-README.md'));
  assert.equal(plan.find((e) => e.relativePath.endsWith('check.sh'))?.isScript, true);

  const toml = new TextDecoder().decode(plan.find((e) => e.relativePath === '.codex/config.toml')!.bytes);
  assert.ok(toml.includes('[mcp_servers.docs]'));

  const zipBytes = downloadCodexPackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildCodexCopyPrompt(samplePack, 'Codex setup:');
  assert.ok(prompt.includes('Codex setup:'));
  assert.ok(prompt.includes('## Codex Config (.codex/config.toml)'));
  assert.ok(prompt.includes('## Exec Rule: git-safe'));
  assert.ok(prompt.includes('## Instructions (AGENTS.md)'));
  assert.ok(prompt.includes('## Skill: audit'));
});

test('saveCodexPackToDirectory merges existing config.toml and AGENTS.md and quarantines scripts', async () => {
  const fs = createMemoryFs({
    '.codex/config.toml': 'model = "old"\nkeep = true\n\n[other]\nflag = 1\n',
    'AGENTS.md': '# Repo Rules\n\nKeep me.\n',
  });

  const res = await saveCodexPackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('.codex/config.toml'));
  assert.ok(res.written.includes('AGENTS.md'));
  assert.ok(res.quarantined.includes('.codex/skills/audit/check.sh'));

  const mergedToml = fs.files.get('.codex/config.toml') as string;
  assert.ok(mergedToml.includes('model = "gpt-5-codex"'));
  assert.ok(mergedToml.includes('keep = true'));
  assert.ok(mergedToml.includes('[other]'));
  assert.ok(mergedToml.includes('[mcp_servers.docs]'));

  const mergedAgents = fs.files.get('AGENTS.md') as string;
  assert.ok(mergedAgents.includes('# Repo Rules'));
  assert.ok(mergedAgents.includes('agentlink:start:agentlink'));
});
