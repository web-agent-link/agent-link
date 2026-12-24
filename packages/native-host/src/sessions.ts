import fs from 'node:fs';
import path from 'node:path';
import type { AgentId } from '@web-agent-link/protocol';
import { LockfileStore, resolveAgentlinkHome } from './security.js';

export interface PersistedSessionRecord {
  sessionId: string;
  agentId: AgentId;
  agentSessionId?: string;
  cwd?: string;
  skillIds: string[];
  mcpNames: string[];
  createdAt: string;
  updatedAt: string;
}

interface SessionsFileData {
  version: 1;
  sessions: PersistedSessionRecord[];
}

export const DEFAULT_STALE_SESSION_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_SESSION_FLUSH_DEBOUNCE_MS = 150;
const RENAME_RETRY_DELAYS_MS = [25, 75];

export interface SessionStoreOptions {
  debounceMs?: number;
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
}

function sameStringArray(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isRetryableRenameError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code = String((err as { code?: unknown }).code);
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SessionStore {
  readonly filePath: string;
  private readonly debounceMs: number;
  private readonly renameFn: (oldPath: string, newPath: string) => Promise<void>;
  private readonly sessions = new Map<string, PersistedSessionRecord>();
  private dirty = false;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private writeSeq = 0;

  constructor(
    private readonly agentlinkHome = resolveAgentlinkHome(),
    options: SessionStoreOptions = {},
  ) {
    this.filePath = path.join(agentlinkHome, 'sessions.json');
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_SESSION_FLUSH_DEBOUNCE_MS);
    this.renameFn = options.renameFn ?? ((oldPath, newPath) => fs.promises.rename(oldPath, newPath));
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<SessionsFileData>;
        if (Array.isArray(parsed.sessions)) {
          for (const rec of parsed.sessions) {
            if (rec && typeof rec.sessionId === 'string') {
              this.sessions.set(rec.sessionId, rec);
            }
          }
        }
      }
    } catch {
      // Recover safely from corrupt metadata file.
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush().catch(() => {
        // Background flush failures must not crash the host pipe.
      });
    }, this.debounceMs);
    this.flushTimer.unref?.();
  }

  private async writeSnapshotAtomic(data: SessionsFileData): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    this.writeSeq += 1;
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${this.writeSeq}.tmp`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

    const maxAttempts = RENAME_RETRY_DELAYS_MS.length + 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await this.renameFn(tmp, this.filePath);
        return;
      } catch (err) {
        if (attempt < maxAttempts - 1 && isRetryableRenameError(err)) {
          await sleepMs(RENAME_RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        await fs.promises.rm(tmp, { force: true }).catch(() => {});
        throw err;
      }
    }
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const next = this.writeChain.then(
      async () => {
        while (this.dirty) {
          this.dirty = false;
          const snapshot: SessionsFileData = {
            version: 1,
            sessions: Array.from(this.sessions.values()),
          };
          try {
            await this.writeSnapshotAtomic(snapshot);
          } catch (err) {
            this.dirty = true;
            throw err;
          }
        }
      },
      async () => {
        if (!this.dirty) return;
        this.dirty = false;
        const snapshot: SessionsFileData = {
          version: 1,
          sessions: Array.from(this.sessions.values()),
        };
        try {
          await this.writeSnapshotAtomic(snapshot);
        } catch (err) {
          this.dirty = true;
          throw err;
        }
      },
    );

    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  list(): PersistedSessionRecord[] {
    return Array.from(this.sessions.values());
  }

  get(sessionId: string): PersistedSessionRecord | undefined {
    return this.sessions.get(sessionId);
  }

  upsert(input: {
    sessionId: string;
    agentId: AgentId;
    agentSessionId?: string;
    cwd?: string;
    skillIds?: string[];
    mcpNames?: string[];
  }): PersistedSessionRecord {
    const existing = this.sessions.get(input.sessionId);
    const nextSkillIds = Array.from(new Set([...(existing?.skillIds ?? []), ...(input.skillIds ?? [])]));
    const nextMcpNames = Array.from(new Set([...(existing?.mcpNames ?? []), ...(input.mcpNames ?? [])]));
    const nextAgentSessionId = input.agentSessionId ?? existing?.agentSessionId;
    const nextCwd = input.cwd ?? existing?.cwd;

    if (
      existing &&
      existing.agentId === input.agentId &&
      existing.agentSessionId === nextAgentSessionId &&
      existing.cwd === nextCwd &&
      sameStringArray(existing.skillIds, nextSkillIds) &&
      sameStringArray(existing.mcpNames, nextMcpNames)
    ) {
      return existing;
    }

    const now = new Date().toISOString();
    const record: PersistedSessionRecord = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      ...(nextAgentSessionId ? { agentSessionId: nextAgentSessionId } : {}),
      ...(nextCwd ? { cwd: nextCwd } : {}),
      skillIds: nextSkillIds,
      mcpNames: nextMcpNames,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.sessions.set(input.sessionId, record);
    this.dirty = true;
    this.scheduleFlush();
    return record;
  }

  delete(sessionId: string): boolean {
    const deleted = this.sessions.delete(sessionId);
    if (deleted) {
      this.dirty = true;
      this.scheduleFlush();
    }
    return deleted;
  }
}

/**
 * Removes stale session-scoped temp skill directories on startup and prunes orphaned lockfile records.
 */
export function sweepStaleSessionDirs(
  agentlinkHome = resolveAgentlinkHome(),
  maxAgeMs = DEFAULT_STALE_SESSION_MS,
  now = Date.now(),
): { removedDirs: string[]; prunedLockEntries: number; removedWorktrees: string[] } {
  const sessionsRoot = path.join(agentlinkHome, 'sessions');
  const removedDirs: string[] = [];

  if (!fs.existsSync(sessionsRoot)) {
    const removedWorktrees = sweepStaleWorktreeDirs(agentlinkHome, maxAgeMs, now);
    return { removedDirs, prunedLockEntries: 0, removedWorktrees };
  }

  for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(sessionsRoot, entry.name);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs >= maxAgeMs) {
        fs.rmSync(full, { recursive: true, force: true });
        removedDirs.push(entry.name);
      }
    } catch {
      // Ignore transient filesystem errors during sweep.
    }
  }

  let prunedLockEntries = 0;
  if (removedDirs.length > 0) {
    const removedSet = new Set(removedDirs);
    const lockStore = new LockfileStore(agentlinkHome);
    const lock = lockStore.read();
    const before = lock.skills.length;
    lock.skills = lock.skills.filter((s) => !(s.sessionId && removedSet.has(s.sessionId)));
    prunedLockEntries = before - lock.skills.length;
    if (prunedLockEntries > 0) {
      lockStore.write(lock);
    }
  }

  const removedWorktrees = sweepStaleWorktreeDirs(agentlinkHome, maxAgeMs, now);
  return { removedDirs, prunedLockEntries, removedWorktrees };
}

function tryPruneGitWorktree(worktreeDir: string): void {
  const gitMarker = path.join(worktreeDir, '.git');
  try {
    if (!fs.existsSync(gitMarker) || !fs.statSync(gitMarker).isFile()) return;
    const text = fs.readFileSync(gitMarker, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match?.[1]) return;
    const gitDir = match[1].trim();
    // Typical layout: <repo>/.git/worktrees/<name>
    const idx = gitDir.replace(/\\/g, '/').lastIndexOf('/.git/worktrees/');
    if (idx > 0) {
      const repoRoot = gitDir.slice(0, idx);
      fs.rmSync(gitDir, { recursive: true, force: true });
      const worktreesMeta = path.join(repoRoot, '.git', 'worktrees');
      if (fs.existsSync(worktreesMeta) && fs.readdirSync(worktreesMeta).length === 0) {
        fs.rmdirSync(worktreesMeta);
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

export function sweepStaleWorktreeDirs(
  agentlinkHome = resolveAgentlinkHome(),
  maxAgeMs = DEFAULT_STALE_SESSION_MS,
  now = Date.now(),
): string[] {
  const worktreesRoot = path.join(agentlinkHome, 'worktrees');
  const removed: string[] = [];
  if (!fs.existsSync(worktreesRoot)) {
    return removed;
  }

  for (const entry of fs.readdirSync(worktreesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(worktreesRoot, entry.name);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs >= maxAgeMs) {
        tryPruneGitWorktree(full);
        fs.rmSync(full, { recursive: true, force: true });
        removed.push(entry.name);
      }
    } catch {
      // Ignore transient filesystem errors during sweep.
    }
  }

  return removed;
}
