import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist', 'standalone');
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: path.join(outDir, 'agentlink-host.cjs'),
});

// Strip hashbang if present when embedding into Node SEA, keeping clean standalone copy
const outPath = path.join(outDir, 'agentlink-host.cjs');
const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
console.log(`Bundled standalone native host -> ${outPath} (${sizeKb} KB)`);
