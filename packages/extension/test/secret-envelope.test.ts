import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SECRET_DEK_BYTES,
  decryptSecret,
  encodeDekBase64,
  encryptSecret,
  generateDekBytes,
  importDekFromBase64,
  importDekKey,
  isEncryptedPayloadV1,
} from '../src/core/secret-envelope.js';

function flipFirstByteBase64(b64: string): string {
  const buf = Buffer.from(b64, 'base64');
  buf[0] = (buf[0]! ^ 0xff) & 0xff;
  return buf.toString('base64');
}

test('secret-envelope encrypts/decrypts round-trip with unique IVs and non-extractable DEK', async () => {
  const rawDek = generateDekBytes();
  assert.equal(rawDek.byteLength, SECRET_DEK_BYTES);
  const dekB64 = encodeDekBase64(rawDek);

  const key = await importDekFromBase64(dekB64);
  assert.equal(key.extractable, false);

  const payload = { token: 'super-secret-value-123', nested: { ok: true } };
  const env1 = await encryptSecret(key, 'https://app.example.com', 'api_token', payload);
  const env2 = await encryptSecret(key, 'https://app.example.com', 'api_token', payload);

  assert.equal(isEncryptedPayloadV1(env1), true);
  assert.notEqual(env1.ivBase64, env2.ivBase64, 'each write must use a fresh random IV');
  assert.equal(JSON.stringify(env1).includes('super-secret-value-123'), false);

  const decrypted = await decryptSecret(key, 'https://app.example.com', 'api_token', env1);
  assert.deepEqual(decrypted, payload);
});

test('secret-envelope rejects tampered ciphertext, tampered IV, cross-origin transplant, and key rename', async () => {
  const key = await importDekKey(generateDekBytes());
  const env = await encryptSecret(key, 'https://a.example.com', 'session_secret', { value: 'classified' });

  // Tampered ciphertext / auth tag
  await assert.rejects(() =>
    decryptSecret(key, 'https://a.example.com', 'session_secret', {
      ...env,
      ciphertextBase64: flipFirstByteBase64(env.ciphertextBase64),
    }),
  );

  // Tampered IV
  await assert.rejects(() =>
    decryptSecret(key, 'https://a.example.com', 'session_secret', {
      ...env,
      ivBase64: flipFirstByteBase64(env.ivBase64),
    }),
  );

  // Cross-origin transplant attack (even with same DEK, AAD blocks it)
  await assert.rejects(() =>
    decryptSecret(key, 'https://b.example.com', 'session_secret', env),
  );

  // Key rename attack within same origin
  await assert.rejects(() =>
    decryptSecret(key, 'https://a.example.com', 'other_key', env),
  );

  // Wrong DEK
  const otherKey = await importDekKey(generateDekBytes());
  await assert.rejects(() =>
    decryptSecret(otherKey, 'https://a.example.com', 'session_secret', env),
  );
});

test('secret-envelope rejects invalid origins, keys, DEK lengths, and malformed envelopes', async () => {
  await assert.rejects(() => importDekKey(new Uint8Array(16)), /exactly 32 bytes/);
  assert.throws(() => encodeDekBase64(new Uint8Array(8)), /exactly 32 bytes/);

  const key = await importDekKey(generateDekBytes());
  await assert.rejects(() => encryptSecret(key, 'http://evil.example.com', 'k', 'v'), /Origin not allowed/);
  await assert.rejects(() => encryptSecret(key, 'https://a.example.com', '../bad', 'v'), /Invalid cache key/);
  await assert.rejects(() => decryptSecret(key, 'https://a.example.com', 'k', { v: 2 } as never), /Invalid encrypted/);
});
