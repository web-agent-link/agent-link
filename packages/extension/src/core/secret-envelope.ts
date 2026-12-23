import { decodeBase64Strict } from '@web-agent-link/core-engine';
import { isAllowedWebOrigin, normalizeOrigin } from './consent.js';
import { isValidCacheKey } from './origin-cache.js';

export const SECRET_DEK_BYTES = 32; // AES-256
export const SECRET_IV_BYTES = 12; // 96-bit GCM nonce
export const SECRET_TAG_BYTES = 16; // 128-bit GCM auth tag

export interface EncryptedPayloadV1 {
  v: 1;
  alg: 'AES-256-GCM';
  ivBase64: string;
  ciphertextBase64: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function assertNormalizedOriginAndKey(origin: string, key: string): string {
  const norm = normalizeOrigin(origin);
  if (!norm || !isAllowedWebOrigin(norm)) {
    throw new Error(`Origin not allowed for secret encryption: ${origin}`);
  }
  if (!isValidCacheKey(key)) {
    throw new Error(`Invalid cache key for secret encryption: ${key}`);
  }
  return norm;
}

/**
 * Additional Authenticated Data (AAD) binding ciphertext strictly to protocol version,
 * normalized browser-verified origin, and cache key name.
 */
export function buildSecretAad(origin: string, key: string): Uint8Array<ArrayBuffer> {
  const norm = assertNormalizedOriginAndKey(origin, key);
  const encoded = encoder.encode(`agentlink:v1\0${norm}\0${key}`);
  const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  out.set(encoded);
  return out;
}

export function generateDekBytes(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SECRET_DEK_BYTES)));
}

export function encodeDekBase64(bytes: Uint8Array): string {
  if (bytes.byteLength !== SECRET_DEK_BYTES) {
    throw new Error(`DEK must be exactly ${SECRET_DEK_BYTES} bytes`);
  }
  return bytesToBase64(bytes);
}

/**
 * Imports a 32-byte raw DEK as a non-extractable AES-GCM CryptoKey.
 */
export async function importDekKey(rawBytes: Uint8Array): Promise<CryptoKey> {
  if (rawBytes.byteLength !== SECRET_DEK_BYTES) {
    throw new Error(`DEK must be exactly ${SECRET_DEK_BYTES} bytes`);
  }
  const copy = new Uint8Array(new ArrayBuffer(SECRET_DEK_BYTES));
  copy.set(rawBytes);
  try {
    return await crypto.subtle.importKey(
      'raw',
      copy,
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable once inside Web Crypto
      ['encrypt', 'decrypt'],
    );
  } finally {
    copy.fill(0);
  }
}

/**
 * Decodes a base64 DEK, imports it as non-extractable, and zeroes the temporary byte buffer.
 */
export async function importDekFromBase64(keyBase64: string): Promise<CryptoKey> {
  const decoded = decodeBase64Strict(keyBase64);
  try {
    return await importDekKey(decoded);
  } finally {
    decoded.fill(0);
  }
}

export function isEncryptedPayloadV1(value: unknown): value is EncryptedPayloadV1 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    v.alg === 'AES-256-GCM' &&
    typeof v.ivBase64 === 'string' &&
    v.ivBase64.length > 0 &&
    typeof v.ciphertextBase64 === 'string' &&
    v.ciphertextBase64.length > 0
  );
}

export async function encryptSecret(
  dekKey: CryptoKey,
  origin: string,
  key: string,
  value: unknown,
): Promise<EncryptedPayloadV1> {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Secret value must be JSON-serializable');
  }

  const aad = buildSecretAad(origin, key);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SECRET_IV_BYTES)));
  const plaintext = encoder.encode(serialized);

  try {
    const cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: SECRET_TAG_BYTES * 8 },
      dekKey,
      plaintext,
    );
    return {
      v: 1,
      alg: 'AES-256-GCM',
      ivBase64: bytesToBase64(iv),
      ciphertextBase64: bytesToBase64(new Uint8Array(cipherBuf)),
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function decryptSecret(
  dekKey: CryptoKey,
  origin: string,
  key: string,
  envelope: EncryptedPayloadV1,
): Promise<unknown> {
  if (!isEncryptedPayloadV1(envelope)) {
    throw new Error('Invalid encrypted payload envelope');
  }
  const aad = buildSecretAad(origin, key);

  const ivDecoded = decodeBase64Strict(envelope.ivBase64);
  if (ivDecoded.byteLength !== SECRET_IV_BYTES) {
    throw new Error(`Invalid IV length: expected ${SECRET_IV_BYTES} bytes`);
  }
  const iv = new Uint8Array(new ArrayBuffer(ivDecoded.byteLength));
  iv.set(ivDecoded);

  const ctDecoded = decodeBase64Strict(envelope.ciphertextBase64);
  if (ctDecoded.byteLength < SECRET_TAG_BYTES) {
    throw new Error('Ciphertext shorter than GCM authentication tag');
  }
  const ciphertext = new Uint8Array(new ArrayBuffer(ctDecoded.byteLength));
  ciphertext.set(ctDecoded);

  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: SECRET_TAG_BYTES * 8 },
    dekKey,
    ciphertext,
  );
  const plainBytes = new Uint8Array(plainBuf);
  try {
    return JSON.parse(decoder.decode(plainBytes));
  } finally {
    plainBytes.fill(0);
  }
}
