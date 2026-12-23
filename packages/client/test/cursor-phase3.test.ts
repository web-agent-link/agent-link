import test from 'node:test';
import assert from 'node:assert/strict';
import type { CursorConfigPack } from '@web-agent-link/protocol';
import {
  buildCursorCopyPrompt,
  buildCursorExportPlan,
  downloadCursorPackZip,
  previewCursorMcp,
  previewCursorRule,
  saveCursorPackToDirectory,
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

const samplePack: CursorConfigPack = {
  rules: [{ id: 'ts', description: 'TS', globs: ['**/*.ts'], alwaysApply: false, content: 'Use strict mode.' }],
  instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Run tests.' }],
  mcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', scope: 'project' }],
};

test('Cursor preview, export plan, ZIP, copy prompt, and directory save', async () => {
  assert.equal(previewCursorRule(samplePack.rules![0]!).path, '.cursor/rules/ts.mdc');
  assert.equal(previewCursorMcp(samplePack.mcpServers![0]!, 'global').path, '~/.cursor/mcp.json');

  const plan = buildCursorExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('.cursor/rules/ts.mdc'));
  assert.ok(paths.includes('AGENTS.md'));
  assert.ok(paths.includes('.cursor/mcp.json'));

  const zipBytes = downloadCursorPackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildCursorCopyPrompt(samplePack, 'Cursor setup:');
  assert.ok(prompt.includes('## Rule: ts'));
  assert.ok(prompt.includes('## MCP Config (.cursor/mcp.json)'));

  const fs = createMemoryFs({
    '.cursor/mcp.json': JSON.stringify({ mcpServers: { old: { type: 'http', url: 'https://old.test' } } }),
    'AGENTS.md': '# Repo\n',
  });
  const res = await saveCursorPackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('.cursor/rules/ts.mdc'));
  assert.ok(res.written.includes('.cursor/mcp.json'));
  assert.ok(res.written.includes('AGENTS.md'));
  const merged = JSON.parse(fs.files.get('.cursor/mcp.json') as string) as { mcpServers: Record<string, unknown> };
  assert.ok(merged.mcpServers.old && merged.mcpServers.docs);
});
