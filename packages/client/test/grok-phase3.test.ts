import test from 'node:test';
import assert from 'node:assert/strict';
import type { GrokConfigPack } from '@web-agent-link/protocol';
import {
  buildGrokCopyPrompt,
  buildGrokExportPlan,
  downloadGrokPackZip,
  previewGrokConfig,
  previewGrokHookFile,
  previewGrokMcp,
  saveGrokPackToDirectory,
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

const samplePack: GrokConfigPack = {
  config: { model: 'grok-code-fast', sandbox: 'read-only' },
  hooks: [{ id: 'safety', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: './check.sh', timeout: 10 }] }] } }],
  instructions: [{ target: 'AGENTS.md', sectionId: 'agentlink', content: 'Use ESM.' }],
  mcpServers: [{ name: 'fs', transport: 'stdio', command: 'npx', args: ['-y', 'fs-mcp'], scope: 'project', startupTimeoutSec: 30 }],
};

test('Grok Build preview, export plan, ZIP, copy prompt, and directory save', async () => {
  assert.equal(previewGrokConfig(samplePack.config!).path, '~/.grok/config.toml');
  assert.equal(previewGrokHookFile(samplePack.hooks![0]!).path, '.grok/hooks/safety.json');
  assert.equal(previewGrokMcp(samplePack.mcpServers![0]!).validation.valid, true);

  const plan = buildGrokExportPlan(samplePack);
  const paths = plan.map((e) => e.relativePath);
  assert.ok(paths.includes('.grok/config.toml'));
  assert.ok(paths.includes('.grok/hooks/safety.json'));
  assert.ok(paths.includes('AGENTS.md'));

  const zipBytes = downloadGrokPackZip(samplePack);
  assert.equal(zipBytes[0], 0x50);
  assert.equal(zipBytes[1], 0x4b);

  const prompt = buildGrokCopyPrompt(samplePack, 'Grok setup:');
  assert.ok(prompt.includes('## Grok Config (~/.grok/config.toml)'));
  assert.ok(prompt.includes('## Hook: safety'));

  const fs = createMemoryFs({
    '.grok/config.toml': 'model = "old"\nkeep = true\n',
    'AGENTS.md': '# Repo\n',
  });
  const res = await saveGrokPackToDirectory(fs.root, samplePack);
  assert.ok(res.written.includes('.grok/config.toml'));
  assert.ok(res.written.includes('.grok/hooks/safety.json'));
  assert.ok(res.written.includes('AGENTS.md'));
  const mergedCfg = fs.files.get('.grok/config.toml') as string;
  assert.ok(mergedCfg.includes('model = "grok-code-fast"'));
  assert.ok(mergedCfg.includes('keep = true'));
  assert.ok(mergedCfg.includes('[mcp_servers.fs]'));
});
