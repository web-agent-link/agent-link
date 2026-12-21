import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist');
fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'app.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: path.join(outDir, 'app.js'),
});

fs.copyFileSync(path.join(root, 'index.html'), path.join(outDir, 'index.html'));
console.log('Built examples/minimal-web');
