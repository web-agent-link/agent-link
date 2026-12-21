import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

export interface ResolvedExecutable {
  executable: string;
  baseArgs: string[];
  originalPath: string;
}

export function unwrapWindowsShim(shimPath: string): ResolvedExecutable {
  const ext = path.extname(shimPath).toLowerCase();
  if (ext !== '.ps1' && ext !== '.cmd') {
    return { executable: shimPath, baseArgs: [], originalPath: shimPath };
  }

  const basedir = path.dirname(shimPath);
  const content = fs.readFileSync(shimPath, 'utf8');

  // Match npm-generated .ps1 shim: "$basedir/node_modules/.../index.js"
  const ps1Match = content.match(/\$basedir[\\/]+([^\s"']+\.(?:js|mjs|cjs))/i);
  if (ps1Match?.[1]) {
    const entry = path.join(basedir, ps1Match[1].replace(/[\\/]/g, path.sep));
    if (fs.existsSync(entry)) {
      const localNode = path.join(basedir, 'node.exe');
      const nodeBin = fs.existsSync(localNode) ? localNode : process.execPath;
      return { executable: nodeBin, baseArgs: [entry], originalPath: shimPath };
    }
  }

  // Match npm-generated .cmd shim: "%dp0%\node_modules\...\index.js"
  const cmdMatch = content.match(/%dp0%[\\/]*([^\s"']+\.(?:js|mjs|cjs))/i);
  if (cmdMatch?.[1]) {
    const entry = path.join(basedir, cmdMatch[1].replace(/[\\/]/g, path.sep));
    if (fs.existsSync(entry)) {
      const localNode = path.join(basedir, 'node.exe');
      const nodeBin = fs.existsSync(localNode) ? localNode : process.execPath;
      return { executable: nodeBin, baseArgs: [entry], originalPath: shimPath };
    }
  }

  // Safe PowerShell fallback for .ps1 shims without a parseable JS entry (no cmd.exe /c).
  if (ext === '.ps1') {
    return {
      executable: 'powershell.exe',
      baseArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', shimPath],
      originalPath: shimPath,
    };
  }

  return { executable: shimPath, baseArgs: [], originalPath: shimPath };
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

export function resolveAgentExecutable(commandName: string): ResolvedExecutable | null {
  const found = findExecutableOnPath(commandName);
  if (!found) return null;
  return process.platform === 'win32'
    ? unwrapWindowsShim(found)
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
