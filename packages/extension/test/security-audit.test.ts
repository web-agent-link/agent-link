import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isResponseEnvelope, makeRequest, makeResponse } from '@web-agent-link/protocol';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';
import { formatHostErrorBanner } from '../src/core/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..', '..');

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

test('security audit: Chrome and Firefox manifests enforce MV3 minimal permissions and strict CSP', () => {
  const allowedPerms = new Set(['nativeMessaging', 'storage', 'activeTab']);

  for (const target of ['chrome', 'firefox']) {
    const manifestPath = path.join(extRoot, 'dist', target, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      manifest_version: number;
      permissions: string[];
      content_security_policy?: { extension_pages?: string };
      externally_connectable?: unknown;
    };

    assert.equal(manifest.manifest_version, 3, `${target} must use MV3`);
    for (const perm of manifest.permissions) {
      assert.equal(allowedPerms.has(perm), true, `${target} has unexpected permission '${perm}'`);
    }
    const csp = manifest.content_security_policy?.extension_pages ?? '';
    assert.match(csp, /script-src 'self'/, `${target} CSP must lock script-src to 'self'`);
    assert.doesNotMatch(csp, /unsafe-eval|unsafe-inline|https?:\/\//i, `${target} CSP must forbid unsafe/remote scripts`);
    assert.equal(manifest.externally_connectable, undefined, `${target} must not hardcode externally_connectable`);
  }
});

test('security audit: all extension sources avoid unsafe DOM sinks and wildcard postMessage', () => {
  const srcDir = path.join(extRoot, 'src');
  for (const file of walkFiles(srcDir)) {
    if (!file.endsWith('.ts')) continue;
    const text = fs.readFileSync(file, 'utf8');
    const name = path.relative(srcDir, file);
    assert.doesNotMatch(text, /\.innerHTML\s*=/, `${name} must not assign innerHTML`);
    assert.doesNotMatch(text, /\.outerHTML\s*=/, `${name} must not assign outerHTML`);
    assert.doesNotMatch(text, /insertAdjacentHTML\s*\(/, `${name} must not call insertAdjacentHTML`);
    assert.doesNotMatch(text, /document\.write\s*\(/, `${name} must not call document.write`);
    assert.doesNotMatch(text, /\beval\s*\(/, `${name} must not call eval`);
    assert.doesNotMatch(text, /new\s+Function\s*\(/, `${name} must not call new Function`);
    assert.doesNotMatch(text, /postMessage\([\s\S]*?,\s*['"]\*['"]\s*\)/, `${name} must not use wildcard postMessage target`);
  }
});

test('formatHostErrorBanner produces clear actionable copy for all major failure states', () => {
  assert.equal(formatHostErrorBanner('HOST_MISSING').title, 'Helper Not Installed');
  assert.equal(formatHostErrorBanner('HOST_MISSING').retryable, true);
  assert.equal(formatHostErrorBanner('PROTOCOL_MISMATCH').title, 'Update Required');
  assert.equal(formatHostErrorBanner('PROTOCOL_MISMATCH').retryable, false);
  assert.equal(formatHostErrorBanner('TIMEOUT').retryable, true);
  assert.equal(formatHostErrorBanner('DISCONNECTED').retryable, true);
  assert.equal(formatHostErrorBanner('EXEC_FAILED').severity, 'err');
});

test('BridgeRouter clears stale partial chunks on disconnect and recovers cleanly on next wake', async () => {
  let connectCount = 0;
  let currentCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  const received: unknown[] = [];
  const port: RoutePort = {
    origin: 'https://app.example.com',
    postMessage: (m) => received.push(m),
    disconnect: () => {},
  };

  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async () => ({
      'https://app.example.com': { origin: 'https://app.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      connectCount += 1;
      currentCallbacks = cbs;
      return {
        postMessage: (m) => {
          const req = m as { id: string; type: string };
          if (connectCount === 2 && req.type === 'ping') {
            currentCallbacks.onMessage(makeResponse(req.id, { ok: true, protocol: 'v1' }));
          }
        },
        disconnect: () => {},
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
  });

  router.registerPort(port);
  await router.handlePageMessage(port, makeRequest('r1', 'health'));
  // Simulate partial chunk followed by sudden MV3 / host disconnect
  currentCallbacks.onMessage({ id: 'r1', kind: 'chunk', seq: 0, total: 2, chunk: '{"half":', isFinal: false });
  currentCallbacks.onDisconnect('Native host exited');

  assert.ok(isResponseEnvelope(received[0]) && !received[0].ok && received[0].error?.code === 'DISCONNECTED');

  // Next request after wake opens a fresh port and completes cleanly
  await router.handlePageMessage(port, makeRequest('r2', 'ping'));
  assert.equal(connectCount, 2);
  assert.ok(isResponseEnvelope(received[1]) && received[1].ok);
});
