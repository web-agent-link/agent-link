import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { NATIVE_HOST_NAME } from '@web-agent-link/protocol';

if (process.platform === 'win32') {
  for (const key of [
    `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
    `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
  ]) {
    try {
      execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' });
    } catch {
      // Key may not exist.
    }
  }
} else if (process.platform === 'darwin') {
  for (const dir of [
    path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts'),
    path.join(os.homedir(), 'Library/Application Support/Microsoft Edge/NativeMessagingHosts'),
    path.join(os.homedir(), 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts'),
  ]) {
    fs.rmSync(path.join(dir, `${NATIVE_HOST_NAME}.json`), { force: true });
  }
} else {
  for (const dir of [
    path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/chromium/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/microsoft-edge/NativeMessagingHosts'),
    path.join(os.homedir(), '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts'),
    path.join(os.homedir(), '.mozilla/native-manifests'),
  ]) {
    fs.rmSync(path.join(dir, `${NATIVE_HOST_NAME}.json`), { force: true });
  }
}

console.log(`Unregistered dev native messaging host ${NATIVE_HOST_NAME}`);
