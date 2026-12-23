import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isResponseEnvelope,
  makeRequest,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';
import {
  DEK_BYTE_LENGTH,
  KeystoreError,
  createDefaultKeyProtector,
  decodeDekBase64,
  decodeWrappedKeyBase64,
  normalizeVaultOrigin,
  type KeyProtector,
} from '../src/keystore.js';
import { NativeHostRouter } from '../src/router.js';

function createTempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentlink-ks-'));
}

function makeMockProtector(available = true): KeyProtector {
  const master = crypto.randomBytes(32);
  return {
    backend: available ? 'windows-dpapi' : 'unavailable',
    available: () => available,
    async protect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', master, iv);
      cipher.setAAD(Buffer.from(label, 'utf8'));
      const ct = Buffer.concat([cipher.update(bytes), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([iv, tag, ct]);
    },
    async unprotect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
      try {
        const iv = bytes.subarray(0, 12);
        const tag = bytes.subarray(12, 28);
        const ct = bytes.subarray(28);
        const decipher = crypto.createDecipheriv('aes-256-gcm', master, iv);
        decipher.setAAD(Buffer.from(label, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]);
      } catch {
        throw new KeystoreError('EXEC_FAILED', 'Decryption failed');
      }
    },
  };
}

test('keystore validators enforce allowed origins, strict base64, and 32-byte DEK length', () => {
  assert.equal(normalizeVaultOrigin('https://app.example.com/path'), 'https://app.example.com');
  assert.equal(normalizeVaultOrigin('http://localhost:5173/x'), 'http://localhost:5173');
  assert.equal(normalizeVaultOrigin('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
  assert.equal(normalizeVaultOrigin('http://evil.example.com'), null);
  assert.equal(normalizeVaultOrigin('file:///etc/passwd'), null);

  const valid = crypto.randomBytes(DEK_BYTE_LENGTH).toString('base64');
  assert.equal(decodeDekBase64(valid).byteLength, DEK_BYTE_LENGTH);
  assert.throws(() => decodeDekBase64(crypto.randomBytes(16).toString('base64')), /exactly 32 bytes/);
  assert.throws(() => decodeDekBase64('not valid base64!!!'), /strict base64/);
  assert.throws(() => decodeWrappedKeyBase64(''), /non-empty/);
});

test('NativeHostRouter handles vault.wrapKey / unwrapKey and rejects cross-origin unwrap or invalid inputs', async () => {
  const home = createTempHome();
  try {
    const sent: HostOutboundMessage[] = [];
    const router = new NativeHostRouter({
      agentlinkHome: home,
      keyProtector: makeMockProtector(true),
      send: (_id, msg) => sent.push(msg),
    });

    const dekBase64 = crypto.randomBytes(DEK_BYTE_LENGTH).toString('base64');

    // Wrap for origin A
    await router.handleMessage(makeRequest('w1', 'vault.wrapKey', { origin: 'https://a.example.com', keyBase64: dekBase64 }));
    const wrapRes = sent.at(-1);
    assert.ok(isResponseEnvelope(wrapRes) && wrapRes.ok);
    const wrappedKeyBase64 = (wrapRes.data as { wrappedKeyBase64: string }).wrappedKeyBase64;
    assert.notEqual(wrappedKeyBase64, dekBase64);

    // Unwrap for same origin A succeeds
    await router.handleMessage(makeRequest('u1', 'vault.unwrapKey', { origin: 'https://a.example.com', wrappedKeyBase64 }));
    const unwrapOk = sent.at(-1);
    assert.ok(isResponseEnvelope(unwrapOk) && unwrapOk.ok);
    assert.equal((unwrapOk.data as { keyBase64: string }).keyBase64, dekBase64);

    // Cross-origin unwrap with origin B fails
    await router.handleMessage(makeRequest('u2', 'vault.unwrapKey', { origin: 'https://b.example.com', wrappedKeyBase64 }));
    const unwrapCross = sent.at(-1);
    assert.ok(isResponseEnvelope(unwrapCross) && !unwrapCross.ok && unwrapCross.error?.code === 'EXEC_FAILED');

    // Disallowed origin fails with ORIGIN_DENIED
    await router.handleMessage(makeRequest('w2', 'vault.wrapKey', { origin: 'http://evil.example.com', keyBase64: dekBase64 }));
    const badOrigin = sent.at(-1);
    assert.ok(isResponseEnvelope(badOrigin) && !badOrigin.ok && badOrigin.error?.code === 'ORIGIN_DENIED');

    // Wrong DEK length fails with INVALID_REQUEST
    await router.handleMessage(
      makeRequest('w3', 'vault.wrapKey', { origin: 'https://a.example.com', keyBase64: Buffer.from('short').toString('base64') }),
    );
    const badLen = sent.at(-1);
    assert.ok(isResponseEnvelope(badLen) && !badLen.ok && badLen.error?.code === 'INVALID_REQUEST');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('NativeHostRouter fails closed with KEYSTORE_UNAVAILABLE when OS keystore is absent', async () => {
  const home = createTempHome();
  try {
    const sent: HostOutboundMessage[] = [];
    const router = new NativeHostRouter({
      agentlinkHome: home,
      keyProtector: makeMockProtector(false),
      send: (_id, msg) => sent.push(msg),
    });

    await router.handleMessage(
      makeRequest('w1', 'vault.wrapKey', {
        origin: 'https://a.example.com',
        keyBase64: crypto.randomBytes(DEK_BYTE_LENGTH).toString('base64'),
      }),
    );
    const res = sent.at(-1);
    assert.ok(isResponseEnvelope(res) && !res.ok && res.error?.code === 'KEYSTORE_UNAVAILABLE');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('default OS keystore protects and unprotects with label binding when available', async (t) => {
  const protector = createDefaultKeyProtector();
  if (!protector.available()) {
    t.skip(`No OS keystore available on ${process.platform}`);
    return;
  }

  const secret = crypto.randomBytes(DEK_BYTE_LENGTH);
  const wrapped = await protector.protect(secret, 'agentlink:dek:https://a.example.com');
  assert.notEqual(Buffer.from(wrapped).toString('base64'), secret.toString('base64'));

  const roundTripped = await protector.unprotect(wrapped, 'agentlink:dek:https://a.example.com');
  assert.equal(Buffer.from(roundTripped).equals(secret), true);

  // Different label (cross-origin) must fail unprotect
  await assert.rejects(
    () => protector.unprotect(wrapped, 'agentlink:dek:https://b.example.com'),
    (err: unknown) => err instanceof KeystoreError,
  );
});
