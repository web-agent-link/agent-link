import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { decodeBase64Strict } from '@web-agent-link/core-engine';

export const DEK_BYTE_LENGTH = 32; // AES-256 key
export const MAX_WRAPPED_KEY_BYTES = 16 * 1024;
const KEYCHAIN_SERVICE = 'dev.agentlink.vault';
const KEYCHAIN_ACCOUNT = 'master-key-v1';
const KEYSTORE_PROMPT_TIMEOUT_MS = 30_000;
const LINUX_LOCK_RETRY_MS = 50;
const LINUX_LOCK_WAIT_MS = 10_000;
const LINUX_LOCK_STALE_MS = 60_000;

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

export interface CommandExecutionError extends Error {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
}

export interface CommandRunner {
  run(executable: string, args: string[], timeoutMs?: number): Promise<CommandOutput>;
  runWithStdin(
    executable: string,
    args: string[],
    stdinText: string,
    timeoutMs?: number,
  ): Promise<CommandOutput>;
}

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

export function runCommandWithStdin(
  executable: string,
  args: string[],
  stdinText: string,
  timeoutMs = 10_000,
): Promise<CommandOutput> {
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
      (err, stdout, stderr) => {
        if (err) {
          const execErr = err as CommandExecutionError;
          execErr.stdout = typeof stdout === 'string' ? stdout : '';
          execErr.stderr = typeof stderr === 'string' ? stderr : '';
          reject(execErr);
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
    if (!child.stdin) {
      child.kill();
      reject(new Error(`Unable to open stdin pipe for ${executable}`));
      return;
    }
    child.stdin.on('error', () => {
      // Child may exit early, fail to spawn, or time out before consuming stdin.
      // Let execFile's callback settle the promise without crashing on EPIPE.
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function runCommand(
  executable: string,
  args: string[],
  timeoutMs = 5_000,
): Promise<CommandOutput> {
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
      (err, stdout, stderr) => {
        if (err) {
          const execErr = err as CommandExecutionError;
          execErr.stdout = typeof stdout === 'string' ? stdout : '';
          execErr.stderr = typeof stderr === 'string' ? stderr : '';
          reject(execErr);
          return;
        }
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
  });
}

const defaultCommandRunner: CommandRunner = {
  run: runCommand,
  runWithStdin: runCommandWithStdin,
};

function isMacOsItemNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as CommandExecutionError;
  if (e.killed) return false;
  if (e.code === 44) return true;
  return typeof e.stderr === 'string' && /could not be found|errSecItemNotFound|-25300/i.test(e.stderr);
}

function isMacOsDuplicateItem(errOrStderr: unknown): boolean {
  if (typeof errOrStderr === 'string') {
    return /already exists|duplicate item|errSecDuplicateItem|-25299/i.test(errOrStderr);
  }
  if (!errOrStderr || typeof errOrStderr !== 'object') return false;
  const e = errOrStderr as CommandExecutionError;
  if (e.code === 45) return true;
  return typeof e.stderr === 'string' && /already exists|duplicate item|errSecDuplicateItem|-25299/i.test(e.stderr);
}

function isLinuxItemNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as CommandExecutionError;
  if (e.killed) return false;
  return e.code === 1 && !(typeof e.stderr === 'string' && e.stderr.trim().length > 0);
}

function defaultLinuxLockPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  let baseDir = os.tmpdir();
  if (runtimeDir) {
    try {
      if (fs.statSync(runtimeDir).isDirectory()) {
        baseDir = runtimeDir;
      }
    } catch {
      // Fall back to os.tmpdir().
    }
  }
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
  return path.join(baseDir, `agentlink-vault-master-key-${uid}.lock`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withExclusiveFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LINUX_LOCK_WAIT_MS;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Unable to acquire Linux Secret Service key lock');
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LINUX_LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared or became inaccessible; retry until deadline.
      }
      if (Date.now() >= deadline) {
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Timed out waiting for Linux Secret Service key lock');
      }
      await sleep(LINUX_LOCK_RETRY_MS);
    }
  }

  try {
    try {
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
    } catch {
      // Best-effort diagnostic metadata only.
    }
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore unlink error.
    }
  }
}

function truncateDiagnostic(text: string, maxLen = 256): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 3)}...` : collapsed;
}

function formatCommandError(prefix: string, err: unknown): string {
  if (!err || typeof err !== 'object') {
    return `${prefix}: unknown error`;
  }
  const e = err as CommandExecutionError;
  if (e.killed) {
    return `${prefix}: command timed out`;
  }
  if (typeof e.stderr === 'string' && e.stderr.trim().length > 0) {
    return `${prefix}: ${truncateDiagnostic(e.stderr)}`;
  }
  if (e.code !== undefined && e.code !== null) {
    return `${prefix}: exit code ${String(e.code)}`;
  }
  if (typeof e.message === 'string' && e.message.trim().length > 0 && !e.message.startsWith('Command failed:')) {
    return `${prefix}: ${truncateDiagnostic(e.message)}`;
  }
  return `${prefix}: unknown error`;
}

function decodeStrictNonEmptyBase64(value: string, context: string): Buffer {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new KeystoreError('EXEC_FAILED', `${context} returned empty output`);
  }
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Strict(trimmed);
  } catch {
    throw new KeystoreError('EXEC_FAILED', `${context} returned invalid base64`);
  }
  if (bytes.byteLength === 0) {
    throw new KeystoreError('EXEC_FAILED', `${context} returned empty output`);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!fs.statSync(candidate).isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function commandExistsOnPathNoSpawn(
  executable: string,
  pathEnv: string = process.env.PATH ?? '',
): boolean {
  if (path.isAbsolute(executable)) {
    return isExecutableFile(executable);
  }
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, executable);
    if (isExecutableFile(candidate)) {
      return true;
    }
  }
  return false;
}

export function resolvePowerShellPath(options?: {
  systemRoot?: string;
  pathEnv?: string;
}): string | null {
  const systemRoot = options?.systemRoot ?? process.env.SystemRoot ?? 'C:\\Windows';
  const systemCandidate = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (isExecutableFile(systemCandidate)) {
    return systemCandidate;
  }
  const pathEnv = options?.pathEnv ?? process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'powershell.exe');
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function hasLinuxSessionBus(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) {
    return true;
  }
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeDir) {
    return false;
  }
  try {
    return fs.statSync(path.join(runtimeDir, 'bus')).isSocket();
  } catch {
    return false;
  }
}

/**
 * Windows DPAPI protector bound to CurrentUser and SHA-256(label) entropy.
 * All sensitive values travel over stdin/stdout (never CLI args or disk).
 */
export class WindowsDpapiProtector implements KeyProtector {
  readonly backend = 'windows-dpapi' as const;
  private readonly runner: CommandRunner;
  private readonly resolveExecutable: () => string | null;

  constructor(
    runner: CommandRunner = defaultCommandRunner,
    resolveExecutable: () => string | null = () => resolvePowerShellPath(),
  ) {
    this.runner = runner;
    this.resolveExecutable = resolveExecutable;
  }

  available(): boolean {
    return process.platform === 'win32' && this.resolveExecutable() !== null;
  }

  private async runDpapi(mode: 'protect' | 'unprotect', data: Uint8Array, label: string): Promise<Uint8Array> {
    const powershellPath = this.resolveExecutable();
    if (!powershellPath) {
      throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'powershell.exe not found on this system');
    }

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
      '} elseif ($in.mode -eq "unprotect") {',
      '  $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $ent, $scope)',
      '} else {',
      '  throw "Invalid DPAPI mode"',
      '}',
      '[Console]::Out.Write([Convert]::ToBase64String($out))',
    ].join('\n');

    let b64: string;
    try {
      const res = await this.runner.runWithStdin(
        powershellPath,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        payload,
      );
      b64 = res.stdout;
    } catch (err) {
      throw new KeystoreError('EXEC_FAILED', formatCommandError(`DPAPI ${mode} failed`, err));
    }
    return decodeStrictNonEmptyBase64(b64, `DPAPI ${mode}`);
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
export class MacOsKeychainProtector implements KeyProtector {
  readonly backend = 'macos-keychain' as const;
  private cachedRoot: Buffer | null = null;
  private pendingRoot: Promise<Buffer> | null = null;
  private readonly runner: CommandRunner;

  constructor(runner: CommandRunner = defaultCommandRunner) {
    this.runner = runner;
  }

  available(): boolean {
    return process.platform === 'darwin' && commandExistsOnPathNoSpawn('/usr/bin/security');
  }

  private async findMasterKey(): Promise<Buffer | null> {
    try {
      const { stdout } = await this.runner.run(
        '/usr/bin/security',
        ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'],
        KEYSTORE_PROMPT_TIMEOUT_MS,
      );
      const key = decodeStrictNonEmptyBase64(stdout, 'macOS Keychain master key');
      if (key.byteLength !== DEK_BYTE_LENGTH) {
        throw new KeystoreError('EXEC_FAILED', 'Stored Keychain master key has invalid length');
      }
      return key;
    } catch (err) {
      if (err instanceof KeystoreError) throw err;
      if (isMacOsItemNotFound(err)) return null;
      throw new KeystoreError(
        'KEYSTORE_UNAVAILABLE',
        formatCommandError('Unable to read master key from macOS Keychain', err),
      );
    }
  }

  private async readExistingMasterKeyOrThrow(): Promise<Buffer> {
    const existing = await this.findMasterKey();
    if (!existing) {
      throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'macOS Keychain master key not found (not initialized yet)');
    }
    this.cachedRoot = existing;
    return existing;
  }

  private async getOrCreateMasterKey(createIfMissing: boolean): Promise<Buffer> {
    if (this.cachedRoot) return this.cachedRoot;
    if (this.pendingRoot) return this.pendingRoot;

    const load = (async (): Promise<Buffer> => {
      const existing = await this.findMasterKey();
      if (existing) {
        this.cachedRoot = existing;
        return existing;
      }
      if (!createIfMissing) {
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'macOS Keychain master key not found (not initialized yet)');
      }

      const generated = crypto.randomBytes(DEK_BYTE_LENGTH);
      const stdinCommand = `add-generic-password -s "${KEYCHAIN_SERVICE}" -a "${KEYCHAIN_ACCOUNT}" -w "${generated.toString('base64')}"\n`;
      try {
        const res = await this.runner.runWithStdin(
          '/usr/bin/security',
          ['-i'],
          stdinCommand,
          KEYSTORE_PROMPT_TIMEOUT_MS,
        );
        if (res.stderr.trim().length > 0) {
          generated.fill(0);
          if (isMacOsDuplicateItem(res.stderr)) {
            return await this.readExistingMasterKeyOrThrow();
          }
          throw new KeystoreError(
            'KEYSTORE_UNAVAILABLE',
            `Unable to store master key in macOS Keychain: ${truncateDiagnostic(res.stderr)}`,
          );
        }
        this.cachedRoot = generated;
        return generated;
      } catch (err) {
        if (err instanceof KeystoreError) throw err;
        generated.fill(0);
        if (isMacOsDuplicateItem(err)) {
          return await this.readExistingMasterKeyOrThrow();
        }
        throw new KeystoreError(
          'KEYSTORE_UNAVAILABLE',
          formatCommandError('Unable to store master key in macOS Keychain', err),
        );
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
export class LinuxSecretServiceProtector implements KeyProtector {
  readonly backend = 'linux-secret-service' as const;
  private cachedRoot: Buffer | null = null;
  private pendingRoot: Promise<Buffer> | null = null;
  private readonly runner: CommandRunner;
  private readonly lockPath: string;

  constructor(
    runner: CommandRunner = defaultCommandRunner,
    lockPath: string = defaultLinuxLockPath(),
  ) {
    this.runner = runner;
    this.lockPath = lockPath;
  }

  available(): boolean {
    return (
      process.platform === 'linux' &&
      hasLinuxSessionBus(process.env) &&
      commandExistsOnPathNoSpawn('secret-tool')
    );
  }

  private async lookupMasterKey(): Promise<Buffer | null> {
    try {
      const { stdout } = await this.runner.run(
        'secret-tool',
        ['lookup', 'service', KEYCHAIN_SERVICE, 'account', KEYCHAIN_ACCOUNT],
        KEYSTORE_PROMPT_TIMEOUT_MS,
      );
      if (!stdout) return null;
      const key = decodeStrictNonEmptyBase64(stdout, 'Linux Secret Service master key');
      if (key.byteLength !== DEK_BYTE_LENGTH) {
        throw new KeystoreError('EXEC_FAILED', 'Stored keyring master key has invalid length');
      }
      return key;
    } catch (err) {
      if (err instanceof KeystoreError) throw err;
      if (isLinuxItemNotFoundError(err)) return null;
      throw new KeystoreError(
        'KEYSTORE_UNAVAILABLE',
        formatCommandError('Unable to read master key from Linux Secret Service keyring', err),
      );
    }
  }

  private async getOrCreateMasterKey(createIfMissing: boolean): Promise<Buffer> {
    if (this.cachedRoot) return this.cachedRoot;
    if (this.pendingRoot) return this.pendingRoot;

    const load = (async (): Promise<Buffer> => {
      const existing = await this.lookupMasterKey();
      if (existing) {
        this.cachedRoot = existing;
        return existing;
      }
      if (!createIfMissing) {
        throw new KeystoreError('KEYSTORE_UNAVAILABLE', 'Linux Secret Service master key not found (not initialized yet)');
      }

      return await withExclusiveFileLock(this.lockPath, async () => {
        const rechecked = await this.lookupMasterKey();
        if (rechecked) {
          this.cachedRoot = rechecked;
          return rechecked;
        }

        const generated = crypto.randomBytes(DEK_BYTE_LENGTH);
        try {
          await this.runner.runWithStdin(
            'secret-tool',
            [
              'store',
              '--label=AgentLink Vault Master Key',
              'service',
              KEYCHAIN_SERVICE,
              'account',
              KEYCHAIN_ACCOUNT,
            ],
            generated.toString('base64'),
            KEYSTORE_PROMPT_TIMEOUT_MS,
          );
          this.cachedRoot = generated;
          return generated;
        } catch (err) {
          generated.fill(0);
          throw new KeystoreError(
            'KEYSTORE_UNAVAILABLE',
            formatCommandError('Unable to access Linux Secret Service keyring', err),
          );
        }
      });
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
