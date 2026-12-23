import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgyConfigPack } from '@web-agent-link/protocol';
import {
  buildAgyCopyPrompt,
  buildAgyExportPlan,
  downloadAgyPackZip,
  previewAgyMcp,
  previewAgyRule,
  saveAgyPackToDirectory,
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

const samplePack: AgyConfigPack = {
  rules: [{ id: 'style', content: 'Use Zod.' }],
  memory: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
  mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
  skills: [
    {
      id: 'deploy',
      version: '1.0.0',
      scope: 'project',
      wasmTools: [],
      sha256: '0'.repeat(64),
      files: [
        { path: 'SKILL.md', mime: 'text/markdown', contentBase64: b64('---\nname: deploy\ndescription: Deploy\n---\nBody') },
        { path: 'run.sh', mime: 'text/x-shellscript', contentBase64: b64('#!/bin/sh\necho ok') },
      ],
    },
  ],
};

test('agy preview, export plan, ZIP, copy prompt, and directory save', async () => {
  assert.equal(previewAgyMcp(samplePack.mcpServers![0]!, 'global').path, '~/.gemini/config/mcp_config.json');
  assert.equal(previewAgyRule(samplePack.rules![0]!).path, '.agents/rules/style.md');

  const plan = buildAgyExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('.agents/rules/style.md'));
  assert.ok(paths.includes('AGENTS.md'));
  assert.ok(paths.includes('.agents/skills/deploy/SKILL.md'));
  assert.ok(paths.includes('.agents/skills/deploy/run.sh'));
  assert.ok(paths.includes('.agents/mcp_config.json'));
  assert.equal(plan.find((e) => e.relativePath.endsWith('run.sh'))?.isScript, true);

  const zipBytes = downloadAgyPackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildAgyCopyPrompt(samplePack, 'agy setup:');
  assert.ok(prompt.includes('## Rule: style'));
  assert.ok(prompt.includes('## MCP Config (.agents/mcp_config.json)'));

  const fs = createMemoryFs({
    '.agents/mcp_config.json': '\uFEFF{\n  // existing\n  "mcpServers": { "old": { "type": "http", "url": "https://old.test", }, },\n}\n',
    'AGENTS.md': '# Existing\n\nKeep me.\n',
  });
  const res = await saveAgyPackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('.agents/mcp_config.json'));
  assert.ok(res.written.includes('AGENTS.md'));
  assert.ok(res.quarantined.includes('.agents/skills/deploy/run.sh'));

  const mergedMcp = JSON.parse(fs.files.get('.agents/mcp_config.json') as string) as { mcpServers: Record<string, unknown> };
  assert.ok(mergedMcp.mcpServers.old);
  assert.ok(mergedMcp.mcpServers.docs);
});
