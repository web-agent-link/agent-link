import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const icons = {
  16: 'icons/icon16.png',
  48: 'icons/icon48.png',
  128: 'icons/icon128.png',
};

const baseManifest = {
  manifest_version: 3,
  name: 'AgentLink — Local Agent Bridge',
  version: '0.2.1',
  description: 'Connect web apps to your locally installed coding agents on demand (zero daemon).',
  permissions: ['nativeMessaging', 'storage', 'activeTab'],
  icons,
  action: {
    default_title: 'AgentLink',
    default_popup: 'popup.html',
    default_icon: icons,
  },
  background: {
    service_worker: 'background.js',
    type: 'module',
  },
  content_scripts: [
    {
      matches: ['http://localhost/*', 'http://127.0.0.1/*', 'https://*/*'],
      js: ['content.js'],
      run_at: 'document_start',
    },
  ],
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'self'",
  },
};

for (const target of ['chrome', 'firefox']) {
  const outDir = path.join(root, 'dist', target);
  fs.mkdirSync(path.join(outDir, 'icons'), { recursive: true });

  await Promise.all([
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'background.ts')],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outfile: path.join(outDir, 'background.js'),
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'content.ts')],
      bundle: true,
      format: 'iife',
      target: 'es2022',
      outfile: path.join(outDir, 'content.js'),
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'popup', 'popup.ts')],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outfile: path.join(outDir, 'popup.js'),
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'popup', 'consent.ts')],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outfile: path.join(outDir, 'consent.js'),
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'popup', 'review-skill.ts')],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outfile: path.join(outDir, 'review-skill.js'),
    }),
    esbuild.build({
      entryPoints: [path.join(root, 'src', 'popup', 'review-mcp.ts')],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      outfile: path.join(outDir, 'review-mcp.js'),
    }),
  ]);

  for (const rel of Object.values(icons)) {
    fs.copyFileSync(path.join(root, 'src', rel), path.join(outDir, rel));
  }
  fs.copyFileSync(path.join(root, 'src', 'icons', 'logo.svg'), path.join(outDir, 'icons', 'logo.svg'));

  const manifest =
    target === 'firefox'
      ? {
          ...baseManifest,
          background: { scripts: ['background.js'], type: 'module' },
          browser_specific_settings: {
            gecko: { id: 'agentlink@web-agent-link.github.io', strict_min_version: '121.0' },
          },
        }
      : baseManifest;

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.copyFileSync(path.join(root, 'src', 'popup', 'popup.html'), path.join(outDir, 'popup.html'));
  fs.copyFileSync(path.join(root, 'src', 'popup', 'popup.css'), path.join(outDir, 'popup.css'));
  fs.copyFileSync(path.join(root, 'src', 'popup', 'consent.html'), path.join(outDir, 'consent.html'));
  fs.copyFileSync(path.join(root, 'src', 'popup', 'review-skill.html'), path.join(outDir, 'review-skill.html'));
  fs.copyFileSync(path.join(root, 'src', 'popup', 'review-mcp.html'), path.join(outDir, 'review-mcp.html'));
}

console.log('Built @web-agent-link/extension for chrome and firefox (with icons & consent window)');
