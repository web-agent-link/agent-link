import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { decodeBase64Strict } from '@web-agent-link/core-engine';

export const DEK_BYTE_LENGTH = 32; // AES-256 key
export const MAX_WRAPPED_KEY_BYTES = 16 * 1024;
const KEYCHAIN_SERVICE = 'dev.agentlink.vault';
const KEYCHAIN_ACCOUNT = 'master-key-v1';

export interface KeyProtector {
  readonly backend: 'windows-dpapi' | 'macos-keychain' | 'linux-secret-service' | 'unavailable';
  available(): boolean;
  protect(bytes: Uint8Array, label: string): Promise<Uint8Array>;
  unprotect(bytes: Uint8Array, label: string): Promise<Uint8Array>;
}

export class KeystoreError extends Error {
  constructor(
    public readonly code: 'KEYSTORE_UNAVAILABLE' | 'INVALID_REQUEST' | 'EXEC_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'KeystoreError';
  }
}

export function normalizeVaultOrigin(origin: unknown): string | null {
  if (typeof origin !== 'string' || !origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.origin === 'null') return null;
    if (parsed.protocol === 'https:') return parsed.origin;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function vaultLabelForOrigin(origin: string): string {
  return `agentlink:dek:${origin}`;
}

export function decodeDekBase64(keyBase64: unknown): Uint8Array {
  if (typeof keyBase64 !== 'string' || !keyBase64) {
    throw new KeystoreError('INVALID_REQUEST', 'keyBase64 must be a non-empty string');
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Strict(keyBase64);
  } catch {
    throw new KeystoreError('INVALID_REQUEST', 'keyBase64 is not valid strict base64');
  }
  if (bytes.byteLength !== DEK_BYTE_LENGTH) {
    bytes.fill(0);
    throw new KeystoreError('INVALID_REQUEST', `DEK must be exactly ${DEK_BYTE_LENGTH} bytes`);
  }
  return bytes;
}

export function decodeWrappedKeyBase64(wrappedKeyBase64: unknown): Uint8Array {
  if (typeof wrappedKeyBase64 !== 'string' || !wrappedKeyBase64) {
    throw new KeystoreError('INVALID_REQUEST', 'wrappedKeyBase64 must be a non-empty string');
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Strict(wrappedKeyBase64);
  } catch {
    throw new KeystoreError('INVALID_REQUEST', 'wrappedKeyBase64 is not valid strict base64');
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_WRAPPED_KEY_BYTES) {
    throw new KeystoreError('INVALID_REQUEST', `wrappedKeyBase64 length out of range (1..${MAX_WRAPPED_KEY_BYTES} bytes)`);
  }
  return bytes;
}

function wrapWithMasterKey(masterKey: Buffer, plaintext: Uint8Array, label: string): Uint8Array {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  cipher.setAAD(Buffer.from(`agentlink-vault-v1\0${label}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([1]), iv, tag, ciphertext]);
}

function unwrapWithMasterKey(masterKey: Buffer, blob: Uint8Array, label: string): Uint8Array {
  if (blob.byteLength < 1 + 12 + 16 + 1 || blob[0] !== 1) {
    throw new KeystoreError('EXEC_FAILED', 'Invalid wrapped key envelope');
  }
  const iv = blob.subarray(1, 13);
  const tag = blob.subarray(13, 29);
  const ciphertext = blob.subarray(29);
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAAD(Buffer.from(`agentlink-vault-v1\0${label}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function runCommandWithStdin(
  executable: string,
  args: string[],
  stdinText: string,
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout.trim());
      },
    );
    child.stdin?.end(stdinText, 'utf8');
  });
}

function runCommand(
  executable: string,
  args: string[],
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

function commandExistsOnPathNoSpawn(executable: string): boolean {
  if (path.isAbsolute(executable)) {
    try {
      fs.accessSync(executable, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const envPath = process.env.PATH ?? '';
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executable);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      // Try next PATH entry.
    }
  }
  return false;
}

/**
 * Windows DPAPI protector bound to CurrentUser and SHA-256(label) entropy.
 * All sensitive values travel over stdin/stdout (never CLI args or disk).
 */
class WindowsDpapiProtector implements KeyProtector {
  readonly backend = 'windows-dpapi' as const;

  available(): boolean {
    return process.platform === 'win32';
  }

  private async runDpapi(mode: 'protect' | 'unprotect', data: Uint8Array, label: string): Promise<Uint8Array> {
    const entropy = crypto.createHash('sha256').update(label, 'utf8').digest('base64');
    const payload = JSON.stringify({
      mode,
      data: Buffer.from(data).toString('base64'),
      entropy,
    });

    const script = [
      '$ErrorActionPreference = "Stop"',
      'Add-Type -AssemblyName System.Security',
      '$in = [Console]::In.ReadToEnd() | ConvertFrom-Json',
      '$bytes = [Convert]::FromBase64String($in.data)',
      '$ent = [Convert]::FromBase64String($in.entropy)',
      '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
      'if ($in.mode -eq "protect") {',
      '  $out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $ent, $scope)',
      '} else {',
      '  $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $ent, $scope)',
      '}',
      '[Console]::Out.Write([Convert]::ToBase64String($out))',
    ].join('; ');

    try {
      const b64 = await runCommandWithStdin(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        payload,
      );
      return Buffer.from(b64, 'base64');
    } catch (err) {
      throw new KeystoreError(
        'EXEC_FAILED',
        `DPAPI ${mode} failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }
  }

  protect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    return this.runDpapi('protect', bytes, label);
  }

  unprotect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    return this.runDpapi('unprotect', bytes, label);
  }
}

/**
 * macOS Keychain protector: stores a single random 256-bit root key in Keychain
 * and wraps per-origin DEKs with AES-256-GCM + AAD=label inside Node.
 */
class MacOsKeychainProtector implements KeyProtector {
  readonly backend = 'macos-keychain' as const;
  private cachedRoot: Buffer | null = null;
  private pendingRoot: Promise<Buffer> | null = null;

  available(): boolean {
    return process.platform === 'darwin' && commandExistsOnPathNoSpawn('/usr/bin/security');
  }

  private async getOrCreateMasterKey(createIfMissing: boolean): Promise<Buffer> {
    if (this.cachedRoot) return this.cachedRoot;
    if (this.pendingRoot) return this.pendingRoot;

    const load = (async (): Promise<Buffer> => {
      try {
        const out = await runCommand(
          '/usr/bin/security',
          ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
          5_000,
        );
        const key = Buffer.from(out, 'base64');
        if (key.byteLength !== DEK_BYTE_LENGTH) {
          throw new KeystoreError('EXEC_FAILED', 'Stored Keychain master key has invalid length');
        }
        this.cachedRoot = key;
        return key;
      } catch (err) {
        if (!createIfMissing) {
          throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'macOS Keychain master key not found');
        }
        if (err instanceof KeystoreError) throw err;
      }

      const generated = crypto.randomBytes(DEK_BYTE_LENGTH);
      try {
        await runCommand(
          '/usr/bin/security',
          ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w', generated.toString('base64')],
          5_000,
        );
        this.cachedRoot = generated;
        return generated;
      } catch {
        generated.fill(0);
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Unable to store master key in macOS Keychain');
      }
    })();

    this.pendingRoot = load;
    try {
      return await load;
    } finally {
      if (this.pendingRoot === load) this.pendingRoot = null;
    }
  }

  async protect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    const key = await this.getOrCreateMasterKey(true);
    return wrapWithMasterKey(key, bytes, label);
  }

  async unprotect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    const key = await this.getOrCreateMasterKey(false);
    try {
      return unwrapWithMasterKey(key, bytes, label);
    } catch (err) {
      if (err instanceof KeystoreError) throw err;
      throw new KeystoreError('EXEC_FAILED', 'Failed to unwrap key with macOS Keychain master key');
    }
  }
}

/**
 * Linux Secret Service (libsecret) protector via `secret-tool`.
 * Fails closed when no D-Bus keyring / `secret-tool` is available.
 */
class LinuxSecretServiceProtector implements KeyProtector {
  readonly backend = 'linux-secret-service' as const;
  private cachedRoot: Buffer | null = null;
  private pendingRoot: Promise<Buffer> | null = null;

  available(): boolean {
    return (
      process.platform === 'linux' &&
      Boolean(process.env.DBUS_SESSION_BUS_ADDRESS) &&
      commandExistsOnPathNoSpawn('secret-tool')
    );
  }

  private async getOrCreateMasterKey(createIfMissing: boolean): Promise<Buffer> {
    if (this.cachedRoot) return this.cachedRoot;
    if (this.pendingRoot) return this.pendingRoot;

    const load = (async (): Promise<Buffer> => {
      try {
        const out = await runCommand(
          'secret-tool',
          ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
          5_000,
        );
        if (out) {
          const key = Buffer.from(out, 'base64');
          if (key.byteLength !== DEK_BYTE_LENGTH) {
            throw new KeystoreError('EXEC_FAILED', 'Stored keyring master key has invalid length');
          }
          this.cachedRoot = key;
          return key;
        }
      } catch (err) {
        if (err instanceof KeystoreError) throw err;
      }

      if (!createIfMissing) {
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Linux Secret Service master key not found');
      }

      const generated = crypto.randomBytes(DEK_BYTE_LENGTH);
      try {
        await runCommandWithStdin(
          'secret-tool',
          [
            'store',
            `--label=AgentLink Vault Master Key`,
            'service',
            KEYCHAIN_SERVICE,
            'account',
            KEYCHAIN_ACCOUNT,
          ],
          generated.toString('base64'),
        );
        this.cachedRoot = generated;
        return generated;
      } catch {
        generated.fill(0);
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Unable to access Linux Secret Service keyring');
      }
    })();

    this.pendingRoot = load;
    try {
      return await load;
    } finally {
      if (this.pendingRoot === load) this.pendingRoot = null;
    }
  }

  async protect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    const key = await this.getOrCreateMasterKey(true);
    return wrapWithMasterKey(key, bytes, label);
  }

  async unprotect(bytes: Uint8Array, label: string): Promise<Uint8Array> {
    const key = await this.getOrCreateMasterKey(false);
    try {
      return unwrapWithMasterKey(key, bytes, label);
    } catch (err) {
      if (err instanceof KeystoreError) throw err;
      throw new KeystoreError('EXEC_FAILED', 'Failed to unwrap key with Linux Secret Service master key');
    }
  }
}

class UnavailableKeyProtector implements KeyProtector {
  readonly backend = 'unavailable' as const;

  available(): boolean {
    return false;
  }

  async protect(): Promise<Uint8Array> {
    throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'No OS keystore backend is available on this system');
  }

  async unprotect(): Promise<Uint8Array> {
    throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'No OS keystore backend is available on this system');
  }
}

export function createDefaultKeyProtector(): KeyProtector {
  if (process.platform === 'win32') {
    const win = new WindowsDpapiProtector();
    if (win.available()) return win;
  } else if (process.platform === 'darwin') {
    const mac = new MacOsKeychainProtector();
    if (mac.available()) return mac;
  } else if (process.platform === 'linux') {
    const linux = new LinuxSecretServiceProtector();
    if (linux.available()) return linux;
  }
  return new UnavailableKeyProtector();
}
