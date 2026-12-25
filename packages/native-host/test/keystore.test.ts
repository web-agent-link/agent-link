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
  LinuxSecretServiceProtector,
  MacOsKeychainProtector,
  WindowsDpapiProtector,
  commandExistsOnPathNoSpawn,
  createDefaultKeyProtector,
  decodeDekBase64,
  decodeWrappedKeyBase64,
  hasLinuxSessionBus,
  normalizeVaultOrigin,
  resolvePowerShellPath,
  runCommandWithStdin,
  type CommandExecutionError,
  type CommandOutput,
  type CommandRunner,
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

function makeExecError(
  message: string,
  opts: { code?: number | string | null; killed?: boolean; stderr?: string } = {},
): CommandExecutionError {
  const err = new Error(message) as CommandExecutionError;
  err.code = opts.code;
  err.killed = opts.killed;
  err.stderr = opts.stderr ?? '';
  return err;
}

test('runCommandWithStdin rejects cleanly without crashing on early child exit (EPIPE)', async () => {
  const largePayload = 'x'.repeat(256 * 1024);
  await assert.rejects(
    () => runCommandWithStdin(process.execPath, ['-e', 'process.exit(2)'], largePayload, 5_000),
    (err: unknown) => (err as CommandExecutionError).code === 2,
  );
});

test('MacOsKeychainProtector creates via security -i on stdin without -U and handles races/errors safely', async () => {
  let storedKey: string | null = null;
  let storedViaStdin = '';
  const calls: Array<{ kind: 'run' | 'stdin'; args: string[]; timeoutMs?: number }> = [];

  const runner: CommandRunner = {
    async run(_exe, args, timeoutMs): Promise<CommandOutput> {
      calls.push({ kind: 'run', args, timeoutMs });
      if (storedKey === null) {
        throw makeExecError('not found', { code: 44, stderr: 'security: The specified item could not be found in the keychain.' });
      }
      return { stdout: storedKey, stderr: '' };
    },
    async runWithStdin(_exe, args, stdinText, timeoutMs): Promise<CommandOutput> {
      calls.push({ kind: 'stdin', args, timeoutMs });
      assert.deepEqual(args, ['-i']);
      assert.equal(args.includes('-U'), false);
      assert.equal(args.includes('-w'), false);
      assert.match(stdinText, /^add-generic-password -s "dev\.agentlink\.vault" -a "master-key-v1" -w "[A-Za-z0-9+/=]+"$/m);
      assert.equal(stdinText.includes(' -U '), false);
      const match = stdinText.match(/-w "([A-Za-z0-9+/=]+)"/);
      assert.ok(match && match[1]);
      storedKey = match[1];
      storedViaStdin = match[1];
      return { stdout: '', stderr: '' };
    },
  };

  const protector = new MacOsKeychainProtector(runner);
  const dek = crypto.randomBytes(DEK_BYTE_LENGTH);
  const wrapped = await protector.protect(dek, 'agentlink:dek:https://a.example.com');
  assert.ok(storedViaStdin.length > 0);
  assert.ok((calls[0]?.timeoutMs ?? 0) >= 30_000);
  assert.ok((calls[1]?.timeoutMs ?? 0) >= 30_000);

  const unwrapped = await new MacOsKeychainProtector(runner).unprotect(wrapped, 'agentlink:dek:https://a.example.com');
  assert.equal(Buffer.from(unwrapped).equals(dek), true);

  // Transient errors (timeout, locked, canceled) must NOT call add-generic-password.
  for (const err of [
    makeExecError('timeout', { killed: true }),
    makeExecError('locked', { code: 36, stderr: 'errSecInteractionNotAllowed' }),
    makeExecError('canceled', { code: 128, stderr: 'User canceled' }),
  ]) {
    let wrote = false;
    const failRunner: CommandRunner = {
      async run() {
        throw err;
      },
      async runWithStdin() {
        wrote = true;
        return { stdout: '', stderr: '' };
      },
    };
    const p = new MacOsKeychainProtector(failRunner);
    await assert.rejects(
      () => p.protect(dek, 'agentlink:dek:https://a.example.com'),
      (e: unknown) => e instanceof KeystoreError && e.code === 'KEYSTORE_UNAVAILABLE',
    );
    assert.equal(wrote, false);
  }

  // security -i returning exit 0 with duplicate-item stderr re-reads winner key.
  const winnerKey = crypto.randomBytes(DEK_BYTE_LENGTH).toString('base64');
  let findCalls = 0;
  const raceRunner: CommandRunner = {
    async run() {
      findCalls += 1;
      if (findCalls === 1) throw makeExecError('not found', { code: 44 });
      return { stdout: winnerKey, stderr: '' };
    },
    async runWithStdin() {
      return { stdout: '', stderr: 'security: SecKeychainItemCreateFromContent: The specified item already exists in the keychain.' };
    },
  };
  const raceProtector = new MacOsKeychainProtector(raceRunner);
  const raceWrapped = await raceProtector.protect(dek, 'agentlink:dek:https://race.example.com');
  const directWinner = new MacOsKeychainProtector({
    async run() {
      return { stdout: winnerKey, stderr: '' };
    },
    async runWithStdin() {
      throw new Error('should not write');
    },
  });
  const raceUnwrapped = await directWinner.unprotect(raceWrapped, 'agentlink:dek:https://race.example.com');
  assert.equal(Buffer.from(raceUnwrapped).equals(dek), true);

  // security -i returning exit 0 with non-duplicate stderr must fail closed.
  const badStderrProtector = new MacOsKeychainProtector({
    async run() {
      throw makeExecError('not found', { code: 44 });
    },
    async runWithStdin() {
      return { stdout: '', stderr: 'security: unknown failure' };
    },
  });
  await assert.rejects(
    () => badStderrProtector.protect(dek, 'agentlink:dek:https://a.example.com'),
    (e: unknown) => e instanceof KeystoreError && e.code === 'KEYSTORE_UNAVAILABLE',
  );

  // Corrupted master key on unprotect must surface EXEC_FAILED (not KEYSTORE_UNAVAILABLE).
  const corruptProtector = new MacOsKeychainProtector({
    async run() {
      return { stdout: Buffer.from('short').toString('base64'), stderr: '' };
    },
    async runWithStdin() {
      throw new Error('should not write');
    },
  });
  await assert.rejects(
    () => corruptProtector.unprotect(wrapped, 'agentlink:dek:https://a.example.com'),
    (e: unknown) => e instanceof KeystoreError && e.code === 'EXEC_FAILED',
  );
});

test('LinuxSecretServiceProtector avoids overwrite on transient failure and serializes creation with lockfile', async () => {
  const dir = createTempHome();
  const lockPath = path.join(dir, 'vault.lock');
  try {
    const dek = crypto.randomBytes(DEK_BYTE_LENGTH);

    // Transient failures must NOT call secret-tool store.
    for (const err of [
      makeExecError('timeout', { killed: true }),
      makeExecError('dbus down', { code: 1, stderr: 'Cannot autolaunch D-Bus' }),
      makeExecError('unexpected exit', { code: 2, stderr: '' }),
    ]) {
      let wrote = false;
      const p = new LinuxSecretServiceProtector(
        {
          async run() {
            throw err;
          },
          async runWithStdin() {
            wrote = true;
            return { stdout: '', stderr: '' };
          },
        },
        lockPath,
      );
      await assert.rejects(
        () => p.protect(dek, 'agentlink:dek:https://a.example.com'),
        (e: unknown) => e instanceof KeystoreError && e.code === 'KEYSTORE_UNAVAILABLE',
      );
      assert.equal(wrote, false);
    }

    // Two concurrent instances sharing lockPath must only store once and share the same key.
    let storedKey: string | null = null;
    let storeCount = 0;
    const timeouts: number[] = [];
    const sharedRunner: CommandRunner = {
      async run(_exe, _args, timeoutMs): Promise<CommandOutput> {
        if (timeoutMs !== undefined) timeouts.push(timeoutMs);
        if (storedKey === null) {
          throw makeExecError('not found', { code: 1, stderr: '' });
        }
        return { stdout: storedKey, stderr: '' };
      },
      async runWithStdin(_exe, _args, stdinText, timeoutMs): Promise<CommandOutput> {
        if (timeoutMs !== undefined) timeouts.push(timeoutMs);
        await new Promise((r) => setTimeout(r, 30));
        storeCount += 1;
        storedKey = stdinText;
        return { stdout: '', stderr: '' };
      },
    };

    const p1 = new LinuxSecretServiceProtector(sharedRunner, lockPath);
    const p2 = new LinuxSecretServiceProtector(sharedRunner, lockPath);
    const [w1] = await Promise.all([
      p1.protect(dek, 'agentlink:dek:https://a.example.com'),
      p2.protect(dek, 'agentlink:dek:https://a.example.com'),
    ]);
    assert.equal(storeCount, 1);
    assert.ok(timeouts.every((t) => t >= 30_000));
    const u2 = await p2.unprotect(w1, 'agentlink:dek:https://a.example.com');
    assert.equal(Buffer.from(u2).equals(dek), true);
    assert.equal(fs.existsSync(lockPath), false);

    // Stale lockfile is cleaned up and creation succeeds.
    fs.writeFileSync(lockPath, '999999\n', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    const p3 = new LinuxSecretServiceProtector(
      {
        async run() {
          return { stdout: '', stderr: '' };
        },
        async runWithStdin(_exe, _args, stdinText) {
          storedKey = stdinText;
          return { stdout: '', stderr: '' };
        },
      },
      lockPath,
    );
    await p3.protect(dek, 'agentlink:dek:https://stale.example.com');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 strict base64 output validation and concise error diagnostics across all backends', async () => {
  const dek = crypto.randomBytes(DEK_BYTE_LENGTH);
  const label = 'agentlink:dek:https://a.example.com';

  // Windows DPAPI: empty output & invalid base64 rejected; script body omitted from errors.
  for (const stdout of ['', '   ', 'not-valid-base64!!!']) {
    const win = new WindowsDpapiProtector(
      {
        async run() {
          throw new Error('unused');
        },
        async runWithStdin() {
          return { stdout, stderr: '' };
        },
      },
      () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    await assert.rejects(
      () => win.protect(dek, label),
      (e: unknown) => e instanceof KeystoreError && e.code === 'EXEC_FAILED',
    );
  }

  let usedExe = '';
  let usedScript = '';
  const winErr = new WindowsDpapiProtector(
    {
      async run() {
        throw new Error('unused');
      },
      async runWithStdin(exe, args) {
        usedExe = exe;
        usedScript = args[3] ?? '';
        throw makeExecError('Command failed: powershell.exe -Command $ErrorActionPreference = "Stop"; Add-Type ...', {
          code: 1,
          stderr: 'Exception calling "Unprotect": Key not valid for use in specified state.',
        });
      },
    },
    () => 'C:\\Custom\\powershell.exe',
  );
  await assert.rejects(
    () => winErr.unprotect(dek, label),
    (e: unknown) => {
      assert.ok(e instanceof KeystoreError);
      assert.equal(e.code, 'EXEC_FAILED');
      assert.equal(e.message.includes('Add-Type'), false);
      assert.equal(e.message.includes('Key not valid for use in specified state.'), true);
      return true;
    },
  );
  assert.equal(usedExe, 'C:\\Custom\\powershell.exe');
  assert.equal(usedScript.includes('\n'), true);
  assert.equal(usedScript.includes('{;'), false);
  assert.equal(usedScript.includes(';}'), false);
  assert.equal(usedScript.includes('elseif ($in.mode -eq "unprotect")'), true);
  assert.equal(usedScript.includes('throw "Invalid DPAPI mode"'), true);

  const winMissing = new WindowsDpapiProtector(
    {
      async run() {
        throw new Error('should not run');
      },
      async runWithStdin() {
        throw new Error('should not run');
      },
    },
    () => null,
  );
  assert.equal(winMissing.available(), false);
  await assert.rejects(
    () => winMissing.protect(dek, label),
    (e: unknown) => e instanceof KeystoreError && e.code === 'KEYSTORE_UNAVAILABLE',
  );

  // macOS: malformed base64 rejected; concise stderr preserved in diagnostics.
  const macInvalid = new MacOsKeychainProtector({
    async run() {
      return { stdout: '!!!invalid-base64!!!', stderr: '' };
    },
    async runWithStdin() {
      throw new Error('should not write');
    },
  });
  await assert.rejects(
    () => macInvalid.unprotect(dek, label),
    (e: unknown) => e instanceof KeystoreError && e.code === 'EXEC_FAILED' && /invalid base64/i.test(e.message),
  );

  const macStderr = new MacOsKeychainProtector({
    async run() {
      throw makeExecError('locked', { code: 36, stderr: 'errSecInteractionNotAllowed' });
    },
    async runWithStdin() {
      throw new Error('should not write');
    },
  });
  await assert.rejects(
    () => macStderr.protect(dek, label),
    (e: unknown) =>
      e instanceof KeystoreError &&
      e.code === 'KEYSTORE_UNAVAILABLE' &&
      e.message.includes('errSecInteractionNotAllowed'),
  );

  // Linux: malformed base64 rejected; concise stderr preserved in diagnostics.
  const dir = createTempHome();
  try {
    const linuxInvalid = new LinuxSecretServiceProtector(
      {
        async run() {
          return { stdout: '!!!invalid-base64!!!', stderr: '' };
        },
        async runWithStdin() {
          throw new Error('should not write');
        },
      },
      path.join(dir, 'linux.lock'),
    );
    await assert.rejects(
      () => linuxInvalid.unprotect(dek, label),
      (e: unknown) => e instanceof KeystoreError && e.code === 'EXEC_FAILED' && /invalid base64/i.test(e.message),
    );

    const linuxStderr = new LinuxSecretServiceProtector(
      {
        async run() {
          throw makeExecError('dbus error', { code: 1, stderr: 'org.freedesktop.secrets not provided' });
        },
        async runWithStdin() {
          throw new Error('should not write');
        },
      },
      path.join(dir, 'linux2.lock'),
    );
    await assert.rejects(
      () => linuxStderr.protect(dek, label),
      (e: unknown) =>
        e instanceof KeystoreError &&
        e.code === 'KEYSTORE_UNAVAILABLE' &&
        e.message.includes('org.freedesktop.secrets not provided'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 executable lookup rejects directories, resolves PowerShell path, and checks Linux session bus', () => {
  const dir = createTempHome();
  try {
    // Directory matching executable name must return false.
    const fakeDir = path.join(dir, 'secret-tool');
    fs.mkdirSync(fakeDir);
    assert.equal(commandExistsOnPathNoSpawn('secret-tool', dir), false);
    assert.equal(commandExistsOnPathNoSpawn(fakeDir, ''), false);

    // Regular file returns true.
    const fakeFile = path.join(dir, 'real-tool');
    fs.writeFileSync(fakeFile, 'bin', 'utf8');
    fs.chmodSync(fakeFile, 0o755);
    assert.equal(commandExistsOnPathNoSpawn('real-tool', dir), true);

    // resolvePowerShellPath prefers SystemRoot, falls back to PATH, else null.
    const fakeSysRoot = path.join(dir, 'Win');
    const sysPsDir = path.join(fakeSysRoot, 'System32', 'WindowsPowerShell', 'v1.0');
    fs.mkdirSync(sysPsDir, { recursive: true });
    const sysPs = path.join(sysPsDir, 'powershell.exe');
    fs.writeFileSync(sysPs, 'ps', 'utf8');
    fs.chmodSync(sysPs, 0o755);
    const pathPsDir = path.join(dir, 'PathBin');
    fs.mkdirSync(pathPsDir, { recursive: true });
    const pathPs = path.join(pathPsDir, 'powershell.exe');
    fs.writeFileSync(pathPs, 'ps', 'utf8');
    fs.chmodSync(pathPs, 0o755);

    assert.equal(resolvePowerShellPath({ systemRoot: fakeSysRoot, pathEnv: pathPsDir }), sysPs);
    assert.equal(resolvePowerShellPath({ systemRoot: path.join(dir, 'NoWin'), pathEnv: pathPsDir }), pathPs);
    assert.equal(resolvePowerShellPath({ systemRoot: path.join(dir, 'NoWin'), pathEnv: path.join(dir, 'Empty') }), null);

    // hasLinuxSessionBus checks DBUS_SESSION_BUS_ADDRESS and rejects non-socket bus file.
    assert.equal(hasLinuxSessionBus({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }), true);
    assert.equal(hasLinuxSessionBus({ DBUS_SESSION_BUS_ADDRESS: '   ' }), false);
    fs.writeFileSync(path.join(dir, 'bus'), 'not-a-socket', 'utf8');
    assert.equal(hasLinuxSessionBus({ XDG_RUNTIME_DIR: dir }), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
