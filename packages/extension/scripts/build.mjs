import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeIconPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const pad = Math.max(1, Math.floor(size * 0.16));
  const stroke = Math.max(1, Math.floor(size * 0.12));

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter byte
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const inBox = x >= pad && x < size - pad && y >= pad && y < size - pad;
      const isBorder =
        inBox && (x < pad + stroke || x >= size - pad - stroke || y < pad + stroke || y >= size - pad - stroke);
      const isCenter = Math.abs(x - size / 2) < stroke && Math.abs(y - size / 2) < stroke;

      if (isBorder || isCenter) {
        // #ff9e00 accent
        raw[idx] = 0xff;
        raw[idx + 1] = 0x9e;
        raw[idx + 2] = 0x00;
        raw[idx + 3] = 0xff;
      } else {
        // #0b1016 dark background
        raw[idx] = 0x0b;
        raw[idx + 1] = 0x10;
        raw[idx + 2] = 0x16;
        raw[idx + 3] = 0xff;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const icons = {
  16: 'icons/icon16.png',
  48: 'icons/icon48.png',
  128: 'icons/icon128.png',
};

const baseManifest = {
  manifest_version: 3,
  name: 'AgentLink — Local Agent Bridge',
  version: '0.2.0',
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

  for (const [size, rel] of Object.entries(icons)) {
    fs.writeFileSync(path.join(outDir, rel), makeIconPng(Number(size)));
  }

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
