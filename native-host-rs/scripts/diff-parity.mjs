import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeBundleDigest } from '../../packages/core-engine/dist/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const tsBundle = path.join(repoRoot, 'packages/native-host/dist/standalone/agentlink-host.cjs');
const rsBin = path.join(
  repoRoot,
  'native-host-rs/target/release',
  process.platform === 'win32' ? 'agentlink-host.exe' : 'agentlink-host',
);

function encodeFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const hdr = Buffer.alloc(4);
  hdr.writeUInt32LE(body.length, 0);
  return Buffer.concat([hdr, body]);
}

function startHost(cmd, args, homeDir, cwd) {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, AGENTLINK_HOME: homeDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buf = Buffer.alloc(0);
  const waiters = new Map();

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      const msg = JSON.parse(body);
      if (msg && typeof msg.id === 'string' && typeof msg.ok === 'boolean' && !('kind' in msg)) {
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w.resolve(msg);
        }
      }
    }
  });

  const request = (msg, timeoutMs = 15_000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(msg.id);
        reject(new Error(`Timeout waiting for ${msg.id} (${msg.type})`));
      }, timeoutMs);
      waiters.set(msg.id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
      });
      child.stdin.write(encodeFrame(msg));
    });

  const close = () =>
    new Promise((resolve) => {
      child.once('close', resolve);
      child.stdin.end();
    });

  return { request, close };
}

async function runSuite() {
  assert.ok(fs.existsSync(tsBundle), `Missing TS bundle: ${tsBundle}`);
  assert.ok(fs.existsSync(rsBin), `Missing Rust binary: ${rsBin}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlink-parity-'));
  const ws = path.join(tmp, 'ws');
  const tsHome = path.join(tmp, 'ts-home');
  const rsHome = path.join(tmp, 'rs-home');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(tsHome, { recursive: true });
  fs.mkdirSync(rsHome, { recursive: true });

  const cfg = JSON.stringify({ allowedWorkspaces: [ws] });
  fs.writeFileSync(path.join(tsHome, 'config.json'), cfg);
  fs.writeFileSync(path.join(rsHome, 'config.json'), cfg);

  const t0Ts = performance.now();
  const ts = startHost(process.execPath, [tsBundle], tsHome, ws);
  await ts.request({ id: 'boot-ts', protocol: 'v1', type: 'ping' });
  const tsBootMs = performance.now() - t0Ts;

  const t0Rs = performance.now();
  const rs = startHost(rsBin, [], rsHome, ws);
  await rs.request({ id: 'boot-rs', protocol: 'v1', type: 'ping' });
  const rsBootMs = performance.now() - t0Rs;

  const results = [];
  const check = async (name, msg, verify) => {
    const [a, b] = await Promise.all([ts.request(msg), rs.request(msg)]);
    verify(a, b);
    results.push(name);
  };

  try {
    await check('ping', { id: 'p1', protocol: 'v1', type: 'ping' }, (a, b) => {
      assert.deepEqual(a, b);
    });

    await check('health', { id: 'h1', protocol: 'v1', type: 'health' }, (a, b) => {
      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      assert.equal(a.data.protocol, b.data.protocol);
      assert.equal(a.data.ok, b.data.ok);
      assert.equal(a.data.maxConcurrentRuns, b.data.maxConcurrentRuns);
      assert.equal(a.data.maxWarmWorkers, b.data.maxWarmWorkers);
      assert.equal(b.data.engine, 'rust');
    });

    await check('workspaces.list', { id: 'ws1', protocol: 'v1', type: 'workspaces.list' }, (a, b) => {
      assert.equal(a.data.workspaces.length, b.data.workspaces.length);
      assert.equal(a.data.workspaces[0].label, b.data.workspaces[0].label);
    });

    await check(
      'unknown_op',
      { id: 'u1', protocol: 'v1', type: 'cache.get', payload: { key: 'k' } },
      (a, b) => {
        assert.equal(a.ok, false);
        assert.equal(b.ok, false);
        assert.equal(a.error.code, b.error.code);
      },
    );

    await check('malformed_envelope', { id: 'bad1', type: 'nope' }, (a, b) => {
      assert.equal(a.error.code, 'INVALID_REQUEST');
      assert.equal(b.error.code, 'INVALID_REQUEST');
    });

    await check(
      'origin_revoke_invalid',
      { id: 'or0', protocol: 'v1', type: 'origin.revoke', payload: { originKey: 'bad' } },
      (a, b) => {
        assert.equal(a.error.code, b.error.code);
      },
    );

    await check(
      'vault_disallowed_origin',
      {
        id: 'vo1',
        protocol: 'v1',
        type: 'vault.wrapKey',
        payload: { origin: 'http://evil.example.com', keyBase64: crypto.randomBytes(32).toString('base64') },
      },
      (a, b) => {
        assert.equal(a.ok, false);
        assert.equal(b.ok, false);
        assert.equal(a.error.code, b.error.code);
        assert.ok(
          a.error.code === 'ORIGIN_DENIED' || a.error.code === 'KEYSTORE_UNAVAILABLE',
          `Unexpected error code: ${a.error.code}`,
        );
      },
    );

    await check(
      'vault_bad_dek_length',
      {
        id: 'vd1',
        protocol: 'v1',
        type: 'vault.wrapKey',
        payload: { origin: 'https://a.example.com', keyBase64: Buffer.from('short').toString('base64') },
      },
      (a, b) => {
        assert.equal(a.ok, false);
        assert.equal(b.ok, false);
        assert.equal(a.error.code, b.error.code);
        assert.ok(
          a.error.code === 'INVALID_REQUEST' || a.error.code === 'KEYSTORE_UNAVAILABLE',
          `Unexpected error code: ${a.error.code}`,
        );
      },
    );

    // Cross-host DPAPI wrap/unwrap interoperability + latency benchmark!
    const dek = crypto.randomBytes(32).toString('base64');
    const tWrapTs0 = performance.now();
    const tsWrap = await ts.request({
      id: 'vw-ts',
      protocol: 'v1',
      type: 'vault.wrapKey',
      payload: { origin: 'https://interop.example.com', keyBase64: dek },
    });
    const tsWrapMs = performance.now() - tWrapTs0;

    const tWrapRs0 = performance.now();
    const rsWrap = await rs.request({
      id: 'vw-rs',
      protocol: 'v1',
      type: 'vault.wrapKey',
      payload: { origin: 'https://interop.example.com', keyBase64: dek },
    });
    const rsWrapMs = performance.now() - tWrapRs0;

    let interopNote = 'skipped (no OS keystore)';
    if (tsWrap.ok && rsWrap.ok) {
      const tsToRs = await rs.request({
        id: 'vu-1',
        protocol: 'v1',
        type: 'vault.unwrapKey',
        payload: { origin: 'https://interop.example.com', wrappedKeyBase64: tsWrap.data.wrappedKeyBase64 },
      });
      const rsToTs = await ts.request({
        id: 'vu-2',
        protocol: 'v1',
        type: 'vault.unwrapKey',
        payload: { origin: 'https://interop.example.com', wrappedKeyBase64: rsWrap.data.wrappedKeyBase64 },
      });
      assert.equal(tsToRs.ok, true, `TS->RS unwrap failed: ${JSON.stringify(tsToRs)}`);
      assert.equal(rsToTs.ok, true, `RS->TS unwrap failed: ${JSON.stringify(rsToTs)}`);
      assert.equal(tsToRs.data.keyBase64, dek);
      assert.equal(rsToTs.data.keyBase64, dek);
      results.push('vault_cross_host_dpapi_interop');
      interopNote = `PASS (TS wrap: ${tsWrapMs.toFixed(1)}ms, Rust wrap: ${rsWrapMs.toFixed(1)}ms)`;
    }

    // Skill sync quarantine + origin isolation
    const files = [
      { path: 'SKILL.md', contentBase64: Buffer.from('---\nname: pskill\ndescription: Parity\n---\nOk\n').toString('base64'), mime: 'text/markdown' },
      { path: 'scripts/run.sh', contentBase64: Buffer.from('echo ok\n').toString('base64'), mime: 'text/x-shellscript' },
    ];
    const sha256 = await computeBundleDigest(files);
    await check(
      'skills_sync_digest_mismatch',
      {
        id: 'sd1',
        protocol: 'v1',
        type: 'skills.sync',
        originKey: 'o_1111111111111111',
        payload: {
          bundle: { id: 'pskill', version: '1.0.0', scope: 'session', files, wasmTools: [], sha256: 'deadbeef' },
          sessionId: 'sess1',
        },
      },
      (a, b) => {
        assert.equal(a.error.code, 'DIGEST_MISMATCH');
        assert.equal(b.error.code, 'DIGEST_MISMATCH');
      },
    );

    await check(
      'skills_sync_quarantine',
      {
        id: 'ss1',
        protocol: 'v1',
        type: 'skills.sync',
        originKey: 'o_1111111111111111',
        payload: {
          bundle: { id: 'pskill', version: '1.0.0', scope: 'session', files, wasmTools: [], sha256 },
          sessionId: 'sess1',
        },
      },
      (a, b) => {
        assert.equal(a.ok, true);
        assert.equal(b.ok, true);
        assert.deepEqual(a.data.writtenFiles, b.data.writtenFiles);
        assert.deepEqual(a.data.quarantinedFiles, b.data.quarantinedFiles);
      },
    );

    await check(
      'mcp_stdio_blocked',
      {
        id: 'ms1',
        protocol: 'v1',
        type: 'mcp.register',
        originKey: 'o_1111111111111111',
        payload: {
          spec: { name: 'loc', transport: 'stdio', command: 'node', args: ['a.js'], scope: 'session' },
          stdioApproved: true,
        },
      },
      (a, b) => {
        assert.equal(a.error.code, 'STDIO_BLOCKED');
        assert.equal(b.error.code, 'STDIO_BLOCKED');
      },
    );

    await check(
      'origin_revoke_valid',
      { id: 'or1', protocol: 'v1', type: 'origin.revoke', payload: { originKey: 'o_1111111111111111' } },
      (a, b) => {
        assert.equal(a.data.revoked, true);
        assert.equal(b.data.revoked, true);
      },
    );

    console.log(`Differential parity checks PASSED: ${results.length}/${results.length}`);
    for (const r of results) console.log(`  PASS ${r}`);
    console.log(`Boot + first ping: TS=${tsBootMs.toFixed(1)}ms | Rust=${rsBootMs.toFixed(1)}ms`);
    console.log(`Cross-host DPAPI interop: ${interopNote}`);
  } finally {
    await Promise.allSettled([ts.close(), rs.close()]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

await runSuite();
