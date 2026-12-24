import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideRoot, type SameCwdWritePolicy } from './security.js';

export type QueueWaitReason = 'global_limit' | 'agent_limit' | 'cwd_write_lock';

export interface RunSchedulerConfig {
  maxConcurrentRuns: number;
  maxConcurrentPerAgent?: number;
  maxQueuedRuns?: number;
  sameCwdWritePolicy?: SameCwdWritePolicy;
}

export interface WriteLockEntry {
  readonly cwdNorm: string;
  readonly gitRootNorm?: string;
}

export interface SchedulerAcquireRequest {
  runId: string;
  hostReqId: string;
  sessionKey: string;
  originKey?: string;
  agentId: string;
  cwd: string;
  isMutating: boolean;
  onQueued?: (position: number, reason: QueueWaitReason) => void;
}

export interface SchedulerLease {
  readonly runId: string;
  readonly hostReqId: string;
  readonly sessionKey: string;
  readonly agentId: string;
  readonly originKey?: string;
  readonly writeLock?: WriteLockEntry;
  release(): void;
}

export class SchedulerError extends Error {
  constructor(
    public readonly code: 'CONCURRENCY_LIMIT' | 'USER_CANCELLED',
    message: string,
    public readonly retryable = code === 'CONCURRENCY_LIMIT',
  ) {
    super(message);
    this.name = 'SchedulerError';
  }
}

interface QueuedEntry {
  req: SchedulerAcquireRequest;
  writeLock?: WriteLockEntry;
  lastPosition: number;
  lastReason: QueueWaitReason;
  resolve: (lease: SchedulerLease) => void;
  reject: (err: SchedulerError) => void;
}

function normalizeLockPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function writeLocksConflict(a: WriteLockEntry, b: WriteLockEntry): boolean {
  if (a.gitRootNorm && b.gitRootNorm && a.gitRootNorm === b.gitRootNorm) {
    return true;
  }
  return isPathInsideRoot(a.cwdNorm, b.cwdNorm) || isPathInsideRoot(b.cwdNorm, a.cwdNorm);
}

/**
 * Walks upward from `realCwd` to find the enclosing Git worktree/repository root (if any).
 */
export async function findGitRoot(realCwd: string): Promise<string | null> {
  let current = path.resolve(realCwd);
  while (true) {
    try {
      await fs.promises.access(path.join(current, '.git'), fs.constants.F_OK);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

export class RunScheduler {
  readonly maxConcurrentRuns: number;
  readonly maxConcurrentPerAgent: number;
  readonly maxQueuedRuns: number;
  readonly sameCwdWritePolicy: SameCwdWritePolicy;

  private activeGlobal = 0;
  private readonly activeByAgent = new Map<string, number>();
  private readonly activeSessions = new Set<string>();
  private readonly activeWriteLocks: WriteLockEntry[] = [];
  private readonly queue: QueuedEntry[] = [];
  private readonly gitRootFinder: (cwd: string) => Promise<string | null>;

  constructor(
    config: RunSchedulerConfig,
    options?: { findGitRootFn?: (cwd: string) => Promise<string | null> },
  ) {
    this.maxConcurrentRuns = Math.max(1, Math.min(16, Math.floor(config.maxConcurrentRuns || 4)));
    this.maxConcurrentPerAgent = Math.max(
      1,
      Math.min(this.maxConcurrentRuns, Math.floor(config.maxConcurrentPerAgent ?? Math.min(2, this.maxConcurrentRuns))),
    );
    this.maxQueuedRuns = Math.max(0, Math.min(64, Math.floor(config.maxQueuedRuns ?? 16)));
    this.sameCwdWritePolicy = config.sameCwdWritePolicy === 'reject' ? 'reject' : 'queue';
    this.gitRootFinder = options?.findGitRootFn ?? findGitRoot;
  }

  get activeCount(): number {
    return this.activeGlobal;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  hasSession(sessionKey: string): boolean {
    return this.activeSessions.has(sessionKey);
  }

  /**
   * Synchronously reserves a sessionKey before async workspace/binary resolution so two
   * concurrent requests for the same session can never race past the session lock.
   */
  tryReserveSession(sessionKey: string): boolean {
    if (this.activeSessions.has(sessionKey)) {
      return false;
    }
    this.activeSessions.add(sessionKey);
    return true;
  }

  releaseSessionReservation(sessionKey: string): void {
    this.activeSessions.delete(sessionKey);
  }

  private getBlockReason(req: SchedulerAcquireRequest, writeLock?: WriteLockEntry): QueueWaitReason | null {
    if (this.activeGlobal >= this.maxConcurrentRuns) {
      return 'global_limit';
    }
    if ((this.activeByAgent.get(req.agentId) ?? 0) >= this.maxConcurrentPerAgent) {
      return 'agent_limit';
    }
    if (writeLock && this.activeWriteLocks.some((active) => writeLocksConflict(active, writeLock))) {
      return 'cwd_write_lock';
    }
    return null;
  }

  private createLease(req: SchedulerAcquireRequest, writeLock?: WriteLockEntry): SchedulerLease {
    this.activeGlobal += 1;
    this.activeByAgent.set(req.agentId, (this.activeByAgent.get(req.agentId) ?? 0) + 1);
    this.activeSessions.add(req.sessionKey);
    if (writeLock) {
      this.activeWriteLocks.push(writeLock);
    }

    let released = false;
    return {
      runId: req.runId,
      hostReqId: req.hostReqId,
      sessionKey: req.sessionKey,
      agentId: req.agentId,
      ...(req.originKey ? { originKey: req.originKey } : {}),
      ...(writeLock ? { writeLock } : {}),
      release: () => {
        if (released) return;
        released = true;
        this.activeGlobal = Math.max(0, this.activeGlobal - 1);
        const agentCount = (this.activeByAgent.get(req.agentId) ?? 1) - 1;
        if (agentCount <= 0) {
          this.activeByAgent.delete(req.agentId);
        } else {
          this.activeByAgent.set(req.agentId, agentCount);
        }
        if (writeLock) {
          const idx = this.activeWriteLocks.indexOf(writeLock);
          if (idx !== -1) this.activeWriteLocks.splice(idx, 1);
        }
        this.activeSessions.delete(req.sessionKey);
        this.wakeEligible();
      },
    };
  }

  private wakeEligible(): void {
    // Non-HoL FIFO scan: wake every eligible queued entry even if an earlier entry is blocked
    // on a different agent cap or overlapping cwd/git write lock.
    let i = 0;
    while (i < this.queue.length) {
      const entry = this.queue[i]!;
      const reason = this.getBlockReason(entry.req, entry.writeLock);
      if (reason === null) {
        this.queue.splice(i, 1);
        const lease = this.createLease(entry.req, entry.writeLock);
        entry.resolve(lease);
        continue;
      }
      entry.lastReason = reason;
      i += 1;
    }

    this.notifyQueuePositions();
  }

  private notifyQueuePositions(): void {
    for (let i = 0; i < this.queue.length; i++) {
      const entry = this.queue[i]!;
      const position = i + 1;
      const reason = this.getBlockReason(entry.req, entry.writeLock) ?? entry.lastReason;
      if (position !== entry.lastPosition || reason !== entry.lastReason) {
        entry.lastPosition = position;
        entry.lastReason = reason;
        entry.req.onQueued?.(position, reason);
      }
    }
  }

  async acquire(
    req: SchedulerAcquireRequest,
    options?: { sessionPreReserved?: boolean },
  ): Promise<SchedulerLease> {
    if (!options?.sessionPreReserved) {
      if (this.activeSessions.has(req.sessionKey)) {
        throw new SchedulerError(
          'CONCURRENCY_LIMIT',
          `Session '${req.sessionKey}' already has an active or queued run`,
          true,
        );
      }
      this.activeSessions.add(req.sessionKey);
    }

    let writeLock: WriteLockEntry | undefined;
    if (req.isMutating) {
      const gitRoot = await this.gitRootFinder(req.cwd);
      writeLock = {
        cwdNorm: normalizeLockPath(req.cwd),
        ...(gitRoot ? { gitRootNorm: normalizeLockPath(gitRoot) } : {}),
      };
    }

    const reason = this.getBlockReason(req, writeLock);
    if (reason === null) {
      return this.createLease(req, writeLock);
    }

    if (reason === 'cwd_write_lock' && this.sameCwdWritePolicy === 'reject') {
      this.activeSessions.delete(req.sessionKey);
      throw new SchedulerError(
        'CONCURRENCY_LIMIT',
        `Workspace '${req.cwd}' already has an active mutating run`,
        true,
      );
    }

    if (this.queue.length >= this.maxQueuedRuns) {
      this.activeSessions.delete(req.sessionKey);
      throw new SchedulerError(
        'CONCURRENCY_LIMIT',
        this.maxQueuedRuns === 0
          ? `Max concurrent runs (${this.maxConcurrentRuns}) reached`
          : `Run queue limit (${this.maxQueuedRuns}) reached`,
        true,
      );
    }

    return new Promise<SchedulerLease>((resolve, reject) => {
      const position = this.queue.length + 1;
      const entry: QueuedEntry = {
        req,
        ...(writeLock ? { writeLock } : {}),
        lastPosition: position,
        lastReason: reason,
        resolve,
        reject,
      };
      this.queue.push(entry);
      req.onQueued?.(position, reason);
    });
  }

  cancel(target: { runId?: string; requestId?: string }): { cancelled: boolean; wasQueued: boolean; runId?: string } {
    const idx = this.queue.findIndex(
      (entry) =>
        (target.runId && entry.req.runId === target.runId) ||
        (target.requestId && entry.req.hostReqId === target.requestId),
    );
    if (idx === -1) {
      return { cancelled: false, wasQueued: false };
    }
    const [removed] = this.queue.splice(idx, 1);
    this.activeSessions.delete(removed!.req.sessionKey);
    removed!.reject(new SchedulerError('USER_CANCELLED', 'Run cancelled by user', false));
    this.notifyQueuePositions();
    return { cancelled: true, wasQueued: true, runId: removed!.req.runId };
  }

  cancelByOrigin(originKey: string): string[] {
    const cancelledRunIds: string[] = [];
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const entry = this.queue[i]!;
      if (entry.req.originKey === originKey) {
        this.queue.splice(i, 1);
        this.activeSessions.delete(entry.req.sessionKey);
        cancelledRunIds.push(entry.req.runId);
        entry.reject(new SchedulerError('USER_CANCELLED', 'Run cancelled because origin was revoked', false));
      }
    }
    if (cancelledRunIds.length > 0) {
      this.notifyQueuePositions();
    }
    return cancelledRunIds;
  }

  cancelAll(): void {
    const drained = this.queue.splice(0, this.queue.length);
    for (const entry of drained) {
      this.activeSessions.delete(entry.req.sessionKey);
      entry.reject(new SchedulerError('USER_CANCELLED', 'Run cancelled by host shutdown', false));
    }
    this.activeSessions.clear();
  }
}
