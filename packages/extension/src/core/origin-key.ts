import { decodeBase64Strict } from '@web-agent-link/core-engine';
import { normalizeOrigin } from './consent.js';

export const ORIGIN_SALT_BYTES = 32;
const encoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export function generateOriginSaltBase64(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(ORIGIN_SALT_BYTES)));
  try {
    return bytesToBase64(bytes);
  } finally {
    bytes.fill(0);
  }
}

export async function importOriginSaltKey(saltBase64: string): Promise<CryptoKey> {
  const decoded = decodeBase64Strict(saltBase64);
  if (decoded.byteLength !== ORIGIN_SALT_BYTES) {
    decoded.fill(0);
    throw new Error(`originSalt must be exactly ${ORIGIN_SALT_BYTES} bytes`);
  }
  const copy = new Uint8Array(new ArrayBuffer(ORIGIN_SALT_BYTES));
  copy.set(decoded);
  decoded.fill(0);
  try {
    return await crypto.subtle.importKey(
      'raw',
      copy,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  } finally {
    copy.fill(0);
  }
}

export async function deriveOriginKey(saltKey: CryptoKey, origin: string): Promise<string> {
  const norm = normalizeOrigin(origin);
  if (!norm) {
    throw new Error(`Cannot derive originKey for invalid origin '${origin}'`);
  }
  const sig = await crypto.subtle.sign('HMAC', saltKey, encoder.encode(norm));
  return `o_${bytesToHex(new Uint8Array(sig)).slice(0, 16)}`;
}

export function createOriginKeyResolver(loadOrCreateSaltBase64: () => Promise<string>): {
  get(origin: string): Promise<string>;
} {
  let keyPromise: Promise<CryptoKey> | null = null;
  const cache = new Map<string, string>();

  async function getSaltKey(): Promise<CryptoKey> {
    if (!keyPromise) {
      keyPromise = loadOrCreateSaltBase64()
        .then((salt) => importOriginSaltKey(salt))
        .catch((err) => {
          keyPromise = null;
          throw err;
        });
    }
    return keyPromise;
  }

  return {
    async get(origin: string): Promise<string> {
      const norm = normalizeOrigin(origin);
      if (!norm) {
        throw new Error(`Cannot derive originKey for invalid origin '${origin}'`);
      }
      const existing = cache.get(norm);
      if (existing) return existing;
      const key = await getSaltKey();
      const derived = await deriveOriginKey(key, norm);
      cache.set(norm, derived);
      return derived;
    },
  };
}
