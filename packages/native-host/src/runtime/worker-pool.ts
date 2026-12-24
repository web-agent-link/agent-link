import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AgentStreamEvent, PermissionMode } from '@web-agent-link/protocol';

export type WorkerState = 'starting' | 'idle' | 'busy' | 'closing' | 'dead';
export type WorkerTransportKind = 'stream-json' | 'acp' | 'app-server';
export type WorkerEvictReason = 'lru' | 'ttl' | 'fingerprint' | 'crash' | 'revoked' | 'closed' | 'recycle' | 'shutdown';

export const DEFAULT_MAX_WARM_WORKERS = 4;
export const DEFAULT_WORKER_IDLE_TTL_MS = 300_000; // 5 minutes

export interface WorkerDynamicConfig {
  permissionMode?: PermissionMode;
  model?: string;
}

export interface WorkerTurnRequest {
  runId: string;
  sessionId: string;
  prompt: string;
  model?: string;
  permissionMode: PermissionMode;
  timeoutMs: number;
  onEvent: (event: AgentStreamEvent) => void;
}

export interface WorkerTurnOutcome {
  exitCode: number;
  timedOut: boolean;
  cancelled: boolean;
  crashed?: boolean;
  recycle?: boolean;
  errorMessage?: string;
  agentSessionId?: string;
}

export interface WorkerTransport {
  readonly kind: WorkerTransportKind;
  readonly pid: number | undefined;
  readonly agentSessionId?: string;
  readonly isAlive: boolean;
  executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome>;
  /** Returns true if turn was interrupted gracefully and worker remains reusable. */
  cancelTurn(runId: string): Promise<boolean>;
  /** Optional in-place dynamic config update (e.g. set_permission_mode / set_model). */
  updateConfig?(update: WorkerDynamicConfig): Promise<boolean>;
  /** Optional mid-turn steering hook. */
  steer?(prompt: string): Promise<boolean>;
  close(): Promise<void>;
}

export interface WorkerEntry {
  readonly sessionKey: string;
  readonly originKey?: string;
  readonly agentId: string;
  readonly fingerprint: string;
  state: WorkerState;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  turnCount: number;
  agentSessionId?: string;
  dynamicConfig: WorkerDynamicConfig;
  cleanupPaths: string[];
  transport: WorkerTransport;
}

export interface WorkerPoolOptions {
  maxWarmWorkers?: number;
  workerIdleTtlMs?: number;
  now?: () => number;
  onEvict?: (entry: WorkerEntry, reason: WorkerEvictReason) => void;
  cleanupFile?: (filePath: string) => Promise<void>;
}

export interface AcquireWorkerSpec {
  sessionKey: string;
  originKey?: string;
  agentId: string;
  fingerprint: string;
  agentSessionId?: string;
  dynamicConfig: WorkerDynamicConfig;
  cleanupPaths?: string[];
  initialState?: 'busy' | 'idle';
  createTransport: (resumeAgentSessionId?: string) => Promise<WorkerTransport | null>;
}

export interface AcquiredWorkerResult {
  entry: WorkerEntry;
  hit: boolean;
  dynamicUpdated: boolean;
}

export interface WorkerFingerprintInput {
  agentId: string;
  executable: string;
  baseArgs?: string[];
  version?: string | null;
  cwd: string;
  allowUnsafeModes: boolean;
  structuralOptions?: Record<string, unknown>;
  mcpConfigHash?: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function hashMcpConfig(config: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(config), 'utf8').digest('hex');
}

export function computeWorkerFingerprint(input: WorkerFingerprintInput): string {
  const payload = {
    agentId: input.agentId,
    executable: input.executable,
    baseArgs: input.baseArgs ?? [],
    version: input.version ?? null,
    cwd: process.platform === 'win32' ? input.cwd.toLowerCase() : input.cwd,
    allowUnsafeModes: input.allowUnsafeModes,
    structuralOptions: input.structuralOptions ?? {},
    mcpConfigHash: input.mcpConfigHash ?? null,
  };
  return crypto.createHash('sha256').update(stableStringify(payload), 'utf8').digest('hex');
}

function dynamicConfigChanged(a: WorkerDynamicConfig, b: WorkerDynamicConfig): boolean {
  return a.permissionMode !== b.permissionMode || a.model !== b.model;
}

function isOutputEvent(event: AgentStreamEvent): boolean {
  return (
    event.type === 'delta' ||
    event.type === 'thinking' ||
    event.type === 'tool_use' ||
    event.type === 'tool_result'
  );
}

/**
 * Bounded LRU + idle-TTL warm CLI worker pool keyed by filesystem-safe `sessionKey`.
 * Never evicts `'busy'` workers; returns `null` when saturated so callers fall back to one-shot.
 */
export class WorkerPool {
  readonly maxWarmWorkers: number;
  readonly workerIdleTtlMs: number;
  private readonly now: () => number;
  private readonly onEvict?: (entry: WorkerEntry, reason: WorkerEvictReason) => void;
  private readonly cleanupFile: (filePath: string) => Promise<void>;
  private readonly entries = new Map<string, WorkerEntry>();

  constructor(options: WorkerPoolOptions = {}) {
    const rawMax = options.maxWarmWorkers ?? DEFAULT_MAX_WARM_WORKERS;
    this.maxWarmWorkers = Math.max(0, Math.min(16, Math.floor(rawMax)));
    const rawTtl = options.workerIdleTtlMs ?? DEFAULT_WORKER_IDLE_TTL_MS;
    this.workerIdleTtlMs = Math.max(0, Math.floor(rawTtl));
    this.now = options.now ?? Date.now;
    this.onEvict = options.onEvict;
    this.cleanupFile = options.cleanupFile ?? ((filePath) => fs.promises.rm(filePath, { force: true }));
  }

  get size(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.state !== 'closing' && entry.state !== 'dead') {
        count += 1;
      }
    }
    return count;
  }

  get(sessionKey: string): WorkerEntry | undefined {
    return this.entries.get(sessionKey);
  }

  private clearIdleTimer(entry: WorkerEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleTimer(entry: WorkerEntry): void {
    this.clearIdleTimer(entry);
    if (this.workerIdleTtlMs <= 0) return;
    const timer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.state === 'idle' && this.entries.get(entry.sessionKey) === entry) {
        void this.evictEntry(entry, 'ttl');
      }
    }, this.workerIdleTtlMs);
    (timer as { unref?: () => void }).unref?.();
    entry.idleTimer = timer;
  }

  private async cleanupEntryPaths(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await Promise.allSettled(paths.map((p) => this.cleanupFile(p)));
  }

  private async evictEntry(entry: WorkerEntry, reason: WorkerEvictReason): Promise<void> {
    this.clearIdleTimer(entry);
    if (this.entries.get(entry.sessionKey) === entry) {
      this.entries.delete(entry.sessionKey);
    }
    if (entry.state === 'closing' || entry.state === 'dead') {
      return;
    }
    entry.state = 'closing';
    try {
      await entry.transport.close();
    } catch {
      // Best-effort teardown.
    } finally {
      entry.state = 'dead';
      const paths = entry.cleanupPaths;
      entry.cleanupPaths = [];
      await this.cleanupEntryPaths(paths);
      this.onEvict?.(entry, reason);
    }
  }

  private findOldestIdle(): WorkerEntry | null {
    let oldest: WorkerEntry | null = null;
    for (const entry of this.entries.values()) {
      if (entry.state !== 'idle') continue;
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) {
        oldest = entry;
      }
    }
    return oldest;
  }

  async acquireOrCreate(spec: AcquireWorkerSpec): Promise<AcquiredWorkerResult | null> {
    if (this.maxWarmWorkers === 0) {
      return null;
    }

    let resumeAgentSessionId = spec.agentSessionId;
    const existing = this.entries.get(spec.sessionKey);

    if (existing) {
      if (existing.state === 'busy' || existing.state === 'starting') {
        return null;
      }
      if (existing.state === 'dead' || !existing.transport.isAlive) {
        resumeAgentSessionId = resumeAgentSessionId ?? existing.agentSessionId;
        await this.evictEntry(existing, 'crash');
      } else if (existing.state === 'idle') {
        this.clearIdleTimer(existing);
        if (existing.fingerprint === spec.fingerprint) {
          const changed = dynamicConfigChanged(existing.dynamicConfig, spec.dynamicConfig);
          if (!changed) {
            existing.state = spec.initialState ?? 'busy';
            existing.lastUsedAt = this.now();
            if (existing.state === 'idle') this.scheduleIdleTimer(existing);
            return { entry: existing, hit: true, dynamicUpdated: false };
          }
          if (existing.transport.updateConfig) {
            const ok = await existing.transport.updateConfig(spec.dynamicConfig).catch(() => false);
            if (ok && existing.transport.isAlive) {
              existing.dynamicConfig = { ...spec.dynamicConfig };
              existing.state = spec.initialState ?? 'busy';
              existing.lastUsedAt = this.now();
              if (existing.state === 'idle') this.scheduleIdleTimer(existing);
              return { entry: existing, hit: true, dynamicUpdated: true };
            }
          }
        }
        // Structural fingerprint mismatch or dynamic update unsupported -> recycle cleanly.
        resumeAgentSessionId = resumeAgentSessionId ?? existing.agentSessionId;
        await this.evictEntry(existing, 'fingerprint');
      }
    }

    // Enforce bounded pool size by evicting oldest idle worker (never evicting busy workers).
    while (this.size >= this.maxWarmWorkers) {
      const oldest = this.findOldestIdle();
      if (!oldest) {
        return null;
      }
      await this.evictEntry(oldest, 'lru');
    }

    const transport = await spec.createTransport(resumeAgentSessionId);
    if (!transport) {
      return null;
    }

    const entry: WorkerEntry = {
      sessionKey: spec.sessionKey,
      ...(spec.originKey ? { originKey: spec.originKey } : {}),
      agentId: spec.agentId,
      fingerprint: spec.fingerprint,
      state: spec.initialState ?? 'busy',
      lastUsedAt: this.now(),
      idleTimer: null,
      turnCount: 0,
      ...(resumeAgentSessionId ?? transport.agentSessionId
        ? { agentSessionId: resumeAgentSessionId ?? transport.agentSessionId }
        : {}),
      dynamicConfig: { ...spec.dynamicConfig },
      cleanupPaths: spec.cleanupPaths ? [...spec.cleanupPaths] : [],
      transport,
    };

    this.entries.set(spec.sessionKey, entry);
    if (entry.state === 'idle') {
      this.scheduleIdleTimer(entry);
    }
    return { entry, hit: false, dynamicUpdated: false };
  }

  async markIdle(
    sessionKey: string,
    options?: { agentSessionId?: string; recycle?: boolean; incrementTurn?: boolean },
  ): Promise<void> {
    const entry = this.entries.get(sessionKey);
    if (!entry) return;

    if (options?.agentSessionId) {
      entry.agentSessionId = options.agentSessionId;
    } else if (entry.transport.agentSessionId) {
      entry.agentSessionId = entry.transport.agentSessionId;
    }
    if (options?.incrementTurn !== false) {
      entry.turnCount += 1;
    }

    if (options?.recycle) {
      await this.evictEntry(entry, 'recycle');
      return;
    }
    if (!entry.transport.isAlive || entry.state === 'closing' || entry.state === 'dead') {
      await this.evictEntry(entry, 'crash');
      return;
    }

    entry.state = 'idle';
    entry.lastUsedAt = this.now();
    this.scheduleIdleTimer(entry);
  }

  /**
   * Executes a turn on an acquired warm worker with automatic single retry when a reused
   * worker crashes before emitting any output (`delta`, `thinking`, `tool_use`, `tool_result`).
   */
  async executeTurnWithRetry(params: {
    acquired: AcquiredWorkerResult;
    turn: WorkerTurnRequest;
    retryFresh: (resumeAgentSessionId?: string) => Promise<WorkerTurnOutcome>;
  }): Promise<WorkerTurnOutcome> {
    const { entry, hit } = params.acquired;
    let emittedOutput = false;
    const wrappedTurn: WorkerTurnRequest = {
      ...params.turn,
      onEvent: (event) => {
        if (isOutputEvent(event)) emittedOutput = true;
        params.turn.onEvent(event);
      },
    };

    let outcome: WorkerTurnOutcome;
    try {
      outcome = await entry.transport.executeTurn(wrappedTurn);
    } catch (err) {
      outcome = {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }

    if (outcome.agentSessionId) {
      entry.agentSessionId = outcome.agentSessionId;
    } else if (entry.transport.agentSessionId) {
      entry.agentSessionId = entry.transport.agentSessionId;
    }

    if (outcome.crashed) {
      const resumeId = entry.agentSessionId;
      await this.evictEntry(entry, 'crash');
      if (hit && !emittedOutput) {
        return params.retryFresh(resumeId);
      }
      return outcome;
    }

    await this.markIdle(entry.sessionKey, {
      agentSessionId: outcome.agentSessionId,
      recycle: outcome.recycle,
      incrementTurn: true,
    });
    return outcome;
  }

  async closeSession(sessionKey: string): Promise<boolean> {
    const entry = this.entries.get(sessionKey);
    if (!entry) return false;
    await this.evictEntry(entry, 'closed');
    return true;
  }

  async evictByOrigin(originKey: string): Promise<number> {
    const targets: WorkerEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.originKey === originKey) {
        targets.push(entry);
      }
    }
    await Promise.allSettled(targets.map((entry) => this.evictEntry(entry, 'revoked')));
    return targets.length;
  }

  async closeAll(reason: WorkerEvictReason = 'shutdown'): Promise<void> {
    const targets = Array.from(this.entries.values());
    await Promise.allSettled(targets.map((entry) => this.evictEntry(entry, reason)));
  }
}
