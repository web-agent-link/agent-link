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

export class SessionStore {
  readonly filePath: string;

  constructor(private readonly agentlinkHome = resolveAgentlinkHome()) {
    this.filePath = path.join(agentlinkHome, 'sessions.json');
  }

  private readAll(): SessionsFileData {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<SessionsFileData>;
        return {
          version: 1,
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        };
      }
    } catch {
      // Recover safely from corrupt metadata file.
    }
    return { version: 1, sessions: [] };
  }

  private writeAll(data: SessionsFileData): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  list(): PersistedSessionRecord[] {
    return this.readAll().sessions;
  }

  get(sessionId: string): PersistedSessionRecord | undefined {
    return this.readAll().sessions.find((s) => s.sessionId === sessionId);
  }

  upsert(input: {
    sessionId: string;
    agentId: AgentId;
    agentSessionId?: string;
    cwd?: string;
    skillIds?: string[];
    mcpNames?: string[];
  }): PersistedSessionRecord {
    const data = this.readAll();
    const now = new Date().toISOString();
    const existing = data.sessions.find((s) => s.sessionId === input.sessionId);

    const skillSet = new Set([...(existing?.skillIds ?? []), ...(input.skillIds ?? [])]);
    const mcpSet = new Set([...(existing?.mcpNames ?? []), ...(input.mcpNames ?? [])]);

    const record: PersistedSessionRecord = {
      sessionId: input.sessionId,
      agentId: input.agentId,
      ...(input.agentSessionId ?? existing?.agentSessionId
        ? { agentSessionId: input.agentSessionId ?? existing?.agentSessionId }
        : {}),
      ...(input.cwd ?? existing?.cwd ? { cwd: input.cwd ?? existing?.cwd } : {}),
      skillIds: Array.from(skillSet),
      mcpNames: Array.from(mcpSet),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    data.sessions = data.sessions.filter((s) => s.sessionId !== input.sessionId);
    data.sessions.push(record);
    this.writeAll(data);
    return record;
  }

  delete(sessionId: string): boolean {
    const data = this.readAll();
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((s) => s.sessionId !== sessionId);
    if (data.sessions.length !== before) {
      this.writeAll(data);
      return true;
    }
    return false;
  }
}

/**
 * Removes stale session-scoped temp skill directories on startup and prunes orphaned lockfile records.
 */
export function sweepStaleSessionDirs(
  agentlinkHome = resolveAgentlinkHome(),
  maxAgeMs = DEFAULT_STALE_SESSION_MS,
  now = Date.now(),
): { removedDirs: string[]; prunedLockEntries: number } {
  const sessionsRoot = path.join(agentlinkHome, 'sessions');
  const removedDirs: string[] = [];

  if (!fs.existsSync(sessionsRoot)) {
    return { removedDirs, prunedLockEntries: 0 };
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

  return { removedDirs, prunedLockEntries };
}
