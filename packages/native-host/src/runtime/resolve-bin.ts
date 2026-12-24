import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';

export interface ResolvedExecutable {
  executable: string;
  baseArgs: string[];
  originalPath: string;
}

export interface BinaryCacheOptions {
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  resolveFn?: (commandName: string) => Promise<ResolvedExecutable | null>;
  probeVersionFn?: (resolved: ResolvedExecutable) => Promise<string | null>;
  probeHelpFn?: (resolved: ResolvedExecutable) => Promise<string | null>;
  now?: () => number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function parseShimContent(shimPath: string, content: string): { entry?: string; ext: string; basedir: string } {
  const ext = path.extname(shimPath).toLowerCase();
  const basedir = path.dirname(shimPath);
  const ps1Match = content.match(/\$basedir[\\/]+([^\s"']+\.(?:js|mjs|cjs))/i);
  if (ps1Match?.[1]) {
    return { entry: path.join(basedir, ps1Match[1].replace(/[\\/]/g, path.sep)), ext, basedir };
  }
  const cmdMatch = content.match(/%dp0%[\\/]*([^\s"']+\.(?:js|mjs|cjs))/i);
  if (cmdMatch?.[1]) {
    return { entry: path.join(basedir, cmdMatch[1].replace(/[\\/]/g, path.sep)), ext, basedir };
  }
  return { ext, basedir };
}

function shimFallback(shimPath: string, ext: string): ResolvedExecutable {
  if (ext === '.ps1') {
    return {
      executable: 'powershell.exe',
      baseArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', shimPath],
      originalPath: shimPath,
    };
  }
  return { executable: shimPath, baseArgs: [], originalPath: shimPath };
}

async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function execFileTextAsync(executable: string, args: string[], timeoutMs: number): Promise<string> {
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
        resolve(stdout);
      },
    );
  });
}

function pickLocatedCandidate(stdout: string): string | null {
  const candidates = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!candidates.length) return null;

  if (process.platform === 'win32') {
    // Prefer native .exe over .ps1/.cmd shims
    const exe = candidates.find((c) => c.toLowerCase().endsWith('.exe'));
    const ps1 = candidates.find((c) => c.toLowerCase().endsWith('.ps1'));
    const cmd = candidates.find((c) => c.toLowerCase().endsWith('.cmd'));
    return exe ?? ps1 ?? cmd ?? candidates[0]!;
  }
  return candidates[0]!;
}

export function unwrapWindowsShim(shimPath: string): ResolvedExecutable {
  const ext = path.extname(shimPath).toLowerCase();
  if (ext !== '.ps1' && ext !== '.cmd') {
    return { executable: shimPath, baseArgs: [], originalPath: shimPath };
  }

  const content = fs.readFileSync(shimPath, 'utf8');
  const parsed = parseShimContent(shimPath, content);
  if (parsed.entry && fs.existsSync(parsed.entry)) {
    const localNode = path.join(parsed.basedir, 'node.exe');
    const nodeBin = fs.existsSync(localNode) ? localNode : process.execPath;
    return { executable: nodeBin, baseArgs: [parsed.entry], originalPath: shimPath };
  }

  // Safe PowerShell fallback for .ps1 shims without a parseable JS entry (no cmd.exe /c).
  return shimFallback(shimPath, parsed.ext);
}

export async function unwrapWindowsShimAsync(shimPath: string): Promise<ResolvedExecutable> {
  const ext = path.extname(shimPath).toLowerCase();
  if (ext !== '.ps1' && ext !== '.cmd') {
    return { executable: shimPath, baseArgs: [], originalPath: shimPath };
  }

  const content = await fs.promises.readFile(shimPath, 'utf8');
  const parsed = parseShimContent(shimPath, content);
  if (parsed.entry && (await fileExistsAsync(parsed.entry))) {
    const localNode = path.join(parsed.basedir, 'node.exe');
    const nodeBin = (await fileExistsAsync(localNode)) ? localNode : process.execPath;
    return { executable: nodeBin, baseArgs: [parsed.entry], originalPath: shimPath };
  }

  return shimFallback(shimPath, parsed.ext);
}

export function findExecutableOnPath(commandName: string): string | null {
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const stdout = execFileSync(locator, [commandName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    });
    return pickLocatedCandidate(stdout);
  } catch {
    // Check common fallback install dirs on POSIX
    if (process.platform !== 'win32') {
      const home = os.homedir();
      for (const dir of [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ]) {
        const candidate = path.join(dir, commandName);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
}

export async function findExecutableOnPathAsync(commandName: string): Promise<string | null> {
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which';
    const stdout = await execFileTextAsync(locator, [commandName], 3000);
    return pickLocatedCandidate(stdout);
  } catch {
    if (process.platform !== 'win32') {
      const home = os.homedir();
      for (const dir of [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ]) {
        const candidate = path.join(dir, commandName);
        if (await fileExistsAsync(candidate)) return candidate;
      }
    }
    return null;
  }
}

export function resolveAgentExecutable(commandName: string): ResolvedExecutable | null {
  const found = findExecutableOnPath(commandName);
  if (!found) return null;
  return process.platform === 'win32'
    ? unwrapWindowsShim(found)
    : { executable: found, baseArgs: [], originalPath: found };
}

export async function resolveAgentExecutableAsync(commandName: string): Promise<ResolvedExecutable | null> {
  const found = await findExecutableOnPathAsync(commandName);
  if (!found) return null;
  return process.platform === 'win32'
    ? unwrapWindowsShimAsync(found)
    : { executable: found, baseArgs: [], originalPath: found };
}

export function probeVersion(resolved: ResolvedExecutable): string | null {
  try {
    const out = execFileSync(resolved.executable, [...resolved.baseArgs, '--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true,
    });
    const line = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return line ?? null;
  } catch {
    return null;
  }
}

export async function probeVersionAsync(resolved: ResolvedExecutable): Promise<string | null> {
  try {
    const out = await execFileTextAsync(resolved.executable, [...resolved.baseArgs, '--version'], 5000);
    const line = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return line ?? null;
  } catch {
    return null;
  }
}

export async function probeHelpAsync(resolved: ResolvedExecutable): Promise<string | null> {
  try {
    return await execFileTextAsync(resolved.executable, [...resolved.baseArgs, '--help'], 5000);
  } catch {
    return null;
  }
}

export function supportsClaudeDuplexStreamJson(helpText: string | null): boolean {
  if (!helpText) return false;
  return (
    helpText.includes('--input-format') &&
    helpText.includes('--output-format') &&
    helpText.includes('--permission-prompt-tool') &&
    helpText.includes('--include-partial-messages')
  );
}

export class BinaryCache {
  private readonly positiveTtlMs: number;
  private readonly negativeTtlMs: number;
  private readonly resolveFn: (commandName: string) => Promise<ResolvedExecutable | null>;
  private readonly probeVersionFn: (resolved: ResolvedExecutable) => Promise<string | null>;
  private readonly probeHelpFn: (resolved: ResolvedExecutable) => Promise<string | null>;
  private readonly now: () => number;
  private readonly resolvedEntries = new Map<string, CacheEntry<ResolvedExecutable | null>>();
  private readonly versionEntries = new Map<string, CacheEntry<string | null>>();
  private readonly helpEntries = new Map<string, CacheEntry<string | null>>();
  private readonly inFlightResolve = new Map<string, Promise<ResolvedExecutable | null>>();
  private readonly inFlightVersion = new Map<string, Promise<string | null>>();
  private readonly inFlightHelp = new Map<string, Promise<string | null>>();
  private readonly resolveGen = new Map<string, number>();
  private readonly versionGen = new Map<string, number>();
  private readonly helpGen = new Map<string, number>();

  constructor(options: BinaryCacheOptions = {}) {
    this.positiveTtlMs = options.positiveTtlMs ?? 60_000;
    this.negativeTtlMs = options.negativeTtlMs ?? 15_000;
    this.resolveFn = options.resolveFn ?? resolveAgentExecutableAsync;
    this.probeVersionFn = options.probeVersionFn ?? probeVersionAsync;
    this.probeHelpFn = options.probeHelpFn ?? probeHelpAsync;
    this.now = options.now ?? Date.now;
  }

  private versionKey(resolved: ResolvedExecutable): string {
    return `${resolved.executable}\0${resolved.baseArgs.join('\0')}`;
  }

  async resolve(commandName: string, options?: { refresh?: boolean }): Promise<ResolvedExecutable | null> {
    const refresh = Boolean(options?.refresh);
    const now = this.now();

    if (!refresh) {
      const cached = this.resolvedEntries.get(commandName);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
      const pending = this.inFlightResolve.get(commandName);
      if (pending) return pending;
    } else {
      this.resolvedEntries.delete(commandName);
    }

    const gen = (this.resolveGen.get(commandName) ?? 0) + 1;
    this.resolveGen.set(commandName, gen);

    const promise = this.resolveFn(commandName)
      .catch(() => null)
      .then((value) => {
        if (this.resolveGen.get(commandName) === gen) {
          const ttl = value ? this.positiveTtlMs : this.negativeTtlMs;
          this.resolvedEntries.set(commandName, { value, expiresAt: this.now() + ttl });
          this.inFlightResolve.delete(commandName);
        }
        return value;
      });

    this.inFlightResolve.set(commandName, promise);
    return promise;
  }

  async probeVersion(resolved: ResolvedExecutable, options?: { refresh?: boolean }): Promise<string | null> {
    const key = this.versionKey(resolved);
    const refresh = Boolean(options?.refresh);
    const now = this.now();

    if (!refresh) {
      const cached = this.versionEntries.get(key);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
      const pending = this.inFlightVersion.get(key);
      if (pending) return pending;
    } else {
      this.versionEntries.delete(key);
    }

    const gen = (this.versionGen.get(key) ?? 0) + 1;
    this.versionGen.set(key, gen);

    const promise = this.probeVersionFn(resolved)
      .catch(() => null)
      .then((value) => {
        if (this.versionGen.get(key) === gen) {
          const ttl = value !== null ? this.positiveTtlMs : this.negativeTtlMs;
          this.versionEntries.set(key, { value, expiresAt: this.now() + ttl });
          this.inFlightVersion.delete(key);
        }
        return value;
      });

    this.inFlightVersion.set(key, promise);
    return promise;
  }

  async probeHelp(
    resolved: ResolvedExecutable,
    version?: string | null,
    options?: { refresh?: boolean },
  ): Promise<string | null> {
    const key = `${this.versionKey(resolved)}\0${version ?? 'unknown'}`;
    const refresh = Boolean(options?.refresh);
    const now = this.now();

    if (!refresh) {
      const cached = this.helpEntries.get(key);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
      const pending = this.inFlightHelp.get(key);
      if (pending) return pending;
    } else {
      this.helpEntries.delete(key);
    }

    const gen = (this.helpGen.get(key) ?? 0) + 1;
    this.helpGen.set(key, gen);

    const promise = this.probeHelpFn(resolved)
      .catch(() => null)
      .then((value) => {
        if (this.helpGen.get(key) === gen) {
          const ttl = value !== null ? this.positiveTtlMs : this.negativeTtlMs;
          this.helpEntries.set(key, { value, expiresAt: this.now() + ttl });
          this.inFlightHelp.delete(key);
        }
        return value;
      });

    this.inFlightHelp.set(key, promise);
    return promise;
  }

  clear(): void {
    this.resolvedEntries.clear();
    this.versionEntries.clear();
    this.helpEntries.clear();
    this.inFlightResolve.clear();
    this.inFlightVersion.clear();
    this.inFlightHelp.clear();
    this.resolveGen.clear();
    this.versionGen.clear();
    this.helpGen.clear();
  }
}

export const defaultBinaryCache = new BinaryCache();
