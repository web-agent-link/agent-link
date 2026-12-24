import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findGitRoot } from './scheduler.js';
import { assertNoSymlinkInSubpath, resolveAgentlinkHome, SESSION_KEY_RE } from './security.js';

export const DEFAULT_WORKTREES_DIR_NAME = 'worktrees';

export interface EnsuredWorktree {
  /** Effective working directory inside the isolated worktree (preserving relative subdir). */
  cwd: string;
  /** Root directory of the ephemeral git worktree. */
  worktreeRoot: string;
  /** Original enclosing git repository root. */
  repoRoot: string;
  /** Whether a new worktree was created in this call. */
  created: boolean;
}

export class WorktreeError extends Error {
  constructor(
    readonly code: 'INVALID_REQUEST' | 'PATH_REJECTED' | 'EXEC_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeError';
  }
}

function execGit(args: string[], cwd: string, timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || 'git command failed').trim();
          reject(new Error(detail));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export interface WorktreeManagerOptions {
  agentlinkHome?: string;
  gitExecFn?: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
}

/**
 * Manages optional host-scoped ephemeral Git worktrees (`<agentlinkHome>/worktrees/<sessionKey>`)
 * so parallel `workspace-write` sessions can run concurrently on the same repository without
 * file or `.git/index.lock` contention.
 */
export class WorktreeManager {
  readonly worktreesRoot: string;
  private readonly gitExec: (args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;
  private readonly active = new Map<string, { worktreeRoot: string; repoRoot: string }>();

  constructor(options: WorktreeManagerOptions = {}) {
    const home = options.agentlinkHome ?? resolveAgentlinkHome();
    this.worktreesRoot = path.join(home, DEFAULT_WORKTREES_DIR_NAME);
    this.gitExec = options.gitExecFn ?? execGit;
  }

  private worktreePathForSession(sessionKey: string): string {
    if (!SESSION_KEY_RE.test(sessionKey)) {
      throw new WorktreeError('INVALID_REQUEST', `Invalid sessionKey '${sessionKey}'`);
    }
    const worktreeRoot = path.join(this.worktreesRoot, sessionKey);
    assertNoSymlinkInSubpath(worktreeRoot, this.worktreesRoot);
    return worktreeRoot;
  }

  async ensureWorktree(sessionKey: string, cwd: string): Promise<EnsuredWorktree> {
    const repoRoot = await findGitRoot(cwd);
    if (!repoRoot) {
      throw new WorktreeError(
        'INVALID_REQUEST',
        `isolateWorktree requires a Git repository, but '${cwd}' is not inside one`,
      );
    }

    const worktreeRoot = this.worktreePathForSession(sessionKey);
    const relSubdir = path.relative(repoRoot, cwd);
    if (relSubdir.startsWith('..') || path.isAbsolute(relSubdir)) {
      throw new WorktreeError('PATH_REJECTED', `Workspace '${cwd}' escapes git root '${repoRoot}'`);
    }

    const existing = this.active.get(sessionKey);
    if (
      existing &&
      normalizePathForCompare(existing.repoRoot) === normalizePathForCompare(repoRoot) &&
      fs.existsSync(existing.worktreeRoot)
    ) {
      const effectiveCwd = relSubdir ? path.join(existing.worktreeRoot, relSubdir) : existing.worktreeRoot;
      return { cwd: effectiveCwd, worktreeRoot: existing.worktreeRoot, repoRoot, created: false };
    }

    if (existing) {
      await this.removeWorktree(sessionKey);
    }

    await fs.promises.mkdir(this.worktreesRoot, { recursive: true, mode: 0o700 });
    assertNoSymlinkInSubpath(worktreeRoot, this.worktreesRoot);

    if (fs.existsSync(worktreeRoot)) {
      // Stale directory from a previous host process; clear before recreating.
      await this.gitExec(['worktree', 'remove', '--force', worktreeRoot], repoRoot).catch(() => {});
      await fs.promises.rm(worktreeRoot, { recursive: true, force: true }).catch(() => {});
    }

    try {
      await this.gitExec(['worktree', 'add', '--detach', worktreeRoot, 'HEAD'], repoRoot);
    } catch (err) {
      throw new WorktreeError(
        'EXEC_FAILED',
        `Failed to create git worktree: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const realWorktreeRoot = await fs.promises.realpath(worktreeRoot).catch(() => path.resolve(worktreeRoot));
    this.active.set(sessionKey, { worktreeRoot: realWorktreeRoot, repoRoot });
    const effectiveCwd = relSubdir ? path.join(realWorktreeRoot, relSubdir) : realWorktreeRoot;
    return { cwd: effectiveCwd, worktreeRoot: realWorktreeRoot, repoRoot, created: true };
  }

  getActive(sessionKey: string): { worktreeRoot: string; repoRoot: string } | undefined {
    return this.active.get(sessionKey);
  }

  async removeWorktree(sessionKey: string): Promise<boolean> {
    if (!SESSION_KEY_RE.test(sessionKey)) return false;
    const entry = this.active.get(sessionKey);
    this.active.delete(sessionKey);

    const worktreeRoot = entry?.worktreeRoot ?? path.join(this.worktreesRoot, sessionKey);
    if (!entry && !fs.existsSync(worktreeRoot)) {
      return false;
    }

    if (entry) {
      await this.gitExec(['worktree', 'remove', '--force', worktreeRoot], entry.repoRoot).catch(() => {});
      await this.gitExec(['worktree', 'prune'], entry.repoRoot).catch(() => {});
    }
    await fs.promises.rm(worktreeRoot, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async removeByOrigin(originKey: string): Promise<number> {
    const prefix = `${originKey}__`;
    const keys = new Set<string>();
    for (const key of this.active.keys()) {
      if (key.startsWith(prefix)) keys.add(key);
    }
    if (fs.existsSync(this.worktreesRoot)) {
      try {
        for (const entry of fs.readdirSync(this.worktreesRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith(prefix)) {
            keys.add(entry.name);
          }
        }
      } catch {
        // Ignore directory read errors during revocation.
      }
    }
    let removed = 0;
    for (const key of keys) {
      if (await this.removeWorktree(key)) removed += 1;
    }
    return removed;
  }

  async removeAll(): Promise<void> {
    const keys = Array.from(this.active.keys());
    for (const key of keys) {
      await this.removeWorktree(key);
    }
  }
}
