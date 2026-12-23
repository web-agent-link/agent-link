import test from 'node:test';
import assert from 'node:assert/strict';
import type { KiroConfigPack } from '@web-agent-link/protocol';
import {
  buildKiroCopyPrompt,
  buildKiroExportPlan,
  downloadKiroPackZip,
  previewKiroAgent,
  previewKiroHookFile,
  previewKiroMcp,
  previewKiroSteering,
  saveKiroPackToDirectory,
  type DirectoryHandleLike,
  type FileHandleLike,
} from '../src/index.js';

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string | Uint8Array>(Object.entries(initial));
  const dec = new TextDecoder();
  function makeDir(prefix: string): DirectoryHandleLike {
    return {
      async getDirectoryHandle(name: string) { return makeDir(prefix ? `${prefix}/${name}` : name); },
      async getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike> {
        const full = prefix ? `${prefix}/${name}` : name;
        if (!files.has(full) && !options?.create) throw new Error(`Not found: ${full}`);
        return {
          async getFile() {
            const val = files.get(full);
            return { async text() { return typeof val === 'string' ? val : val ? dec.decode(val) : ''; } };
          },
          async createWritable() {
            return { async write(data: Uint8Array | string) { files.set(full, data); }, async close() {} };
          },
        };
      },
    };
  }
  return { root: makeDir(''), files };
}

const samplePack: KiroConfigPack = {
  agents: [{ name: 'reviewer', description: 'Reviewer', prompt: 'Review PRs.' }],
  steering: [{ id: 'conventions', sectionId: 'agentlink', content: 'Use strict TS.' }],
  hooks: [{ id: 'lint', version: 'v1', hooks: [{ name: 'Lint', trigger: 'PostFileSave', action: { type: 'command', command: 'npm run lint' } }] }],
  mcpServers: [{ name: 'unleash', transport: 'stdio', command: 'npx', args: ['-y', '@unleash/mcp@latest'], scope: 'project', autoApprove: ['get_flag_state'] }],
};

test('Kiro preview, export plan, ZIP, copy prompt, and directory save', async () => {
  assert.equal(previewKiroAgent(samplePack.agents![0]!).path, '.kiro/agents/reviewer.json');
  assert.equal(previewKiroSteering(samplePack.steering![0]!).path, '.kiro/steering/conventions.md');
  assert.equal(previewKiroHookFile(samplePack.hooks![0]!).path, '.kiro/hooks/lint.json');
  assert.equal(previewKiroMcp(samplePack.mcpServers![0]!).path, '.kiro/settings/mcp.json');

  const plan = buildKiroExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('.kiro/agents/reviewer.json'));
  assert.ok(paths.includes('.kiro/steering/conventions.md'));
  assert.ok(paths.includes('.kiro/hooks/lint.json'));
  assert.ok(paths.includes('.kiro/settings/mcp.json'));

  const zipBytes = downloadKiroPackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildKiroCopyPrompt(samplePack, 'Kiro setup:');
  assert.ok(prompt.includes('## Agent: reviewer'));
  assert.ok(prompt.includes('## MCP Config (.kiro/settings/mcp.json)'));

  const fs = createMemoryFs({
    '.kiro/steering/conventions.md': '# Existing\n',
    '.kiro/settings/mcp.json': JSON.stringify({ mcpServers: { old: { type: 'http', url: 'https://old.test' } } }),
  });
  const res = await saveKiroPackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('.kiro/steering/conventions.md'));
  assert.ok(res.written.includes('.kiro/settings/mcp.json'));
  const merged = JSON.parse(fs.files.get('.kiro/settings/mcp.json') as string) as { mcpServers: Record<string, unknown> };
  assert.ok(merged.mcpServers.old && merged.mcpServers.unleash);
});
