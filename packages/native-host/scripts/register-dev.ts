import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '@web-agent-link/protocol';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '../..');
const mainJs = path.join(pkgRoot, 'dist', 'src', 'main.js');
const agentlinkHome = path.join(os.homedir(), '.agentlink');
const devDir = path.join(agentlinkHome, 'dev');

const extId = process.argv[2] || process.env.AGENTLINK_EXT_ID;
const firefoxExtId = process.argv[3] || process.env.AGENTLINK_FIREFOX_EXT_ID || 'agentlink@web-agent-link.github.io';
if (!extId || !/^[a-p]{32}$/.test(extId)) {
  console.error('Usage: node dist/scripts/register-dev.js <32-char-chrome-extension-id> [firefox-gecko-id]');
  process.exit(1);
}

fs.mkdirSync(devDir, { recursive: true });

let hostPath: string;
if (process.platform === 'win32') {
  hostPath = path.join(devDir, 'agentlink-host.cmd');
  fs.writeFileSync(hostPath, `@echo off\r\n"${process.execPath}" "${mainJs}" %*\r\n`, 'utf8');
} else {
  hostPath = path.join(devDir, 'agentlink-host.sh');
  fs.writeFileSync(hostPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${mainJs}" "$@"\n`, 'utf8');
  fs.chmodSync(hostPath, 0o755);
}

const manifestPath = path.join(devDir, `${NATIVE_HOST_NAME}.json`);
const chromeManifest = {
  name: NATIVE_HOST_NAME,
  description: 'AgentLink on-demand local agent bridge (dev)',
  path: hostPath,
  type: 'stdio',
  allowed_origins: [`chrome-extension://${extId}/`],
};
fs.writeFileSync(manifestPath, JSON.stringify(chromeManifest, null, 2), 'utf8');

const firefoxManifestPath = path.join(devDir, `${NATIVE_HOST_NAME}.firefox.json`);
const firefoxManifest = {
  name: NATIVE_HOST_NAME,
  description: 'AgentLink on-demand local agent bridge (dev)',
  path: hostPath,
  type: 'stdio',
  allowed_extensions: [firefoxExtId],
};
fs.writeFileSync(firefoxManifestPath, JSON.stringify(firefoxManifest, null, 2), 'utf8');

if (process.platform === 'win32') {
  for (const key of [
    `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  ]) {
    execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], {
      stdio: 'inherit',
    });
  }
  execFileSync(
    'reg',
    ['add', `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', firefoxManifestPath, '/f'],
    { stdio: 'inherit' },
  );
} else if (process.platform === 'darwin') {
  for (const dir of [
    path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
    path.join(os.homedir(), 'Library/Application Support/Microsoft Edge/NativeMessagingHosts'),
    path.join(os.homedir(), 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(dir, `${NATIVE_HOST_NAME}.json`));
  }
  const ffDir = path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts');
  fs.mkdirSync(ffDir, { recursive: true });
  fs.copyFileSync(firefoxManifestPath, path.join(ffDir, `${NATIVE_HOST_NAME}.json`));
} else {
  for (const dir of [
    path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/chromium/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/microsoft-edge/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(dir, `${NATIVE_HOST_NAME}.json`));
  }
  const ffDir = path.join(os.homedir(), '.mozilla/native-manifests');
  fs.mkdirSync(ffDir, { recursive: true });
  fs.copyFileSync(firefoxManifestPath, path.join(ffDir, `${NATIVE_HOST_NAME}.json`));
}

console.log(`Registered ${NATIVE_HOST_NAME} for chrome-extension://${extId}/ and Firefox (${firefoxExtId})`);
