import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_PROMPT_BYTES,
  ORIGIN_KEY_RE,
  PROTOCOL_VERSION,
  isRequestEnvelope,
  makeError,
  makeErrorResponse,
  makeResponse,
  type AgentInfo,
  type AgentStreamEvent,
  type CancelRequest,
  type ChatRequest,
  type CoreEngine,
  type HealthInfo,
  type HostOutboundMessage,
  type McpServerSpec,
  type OriginRevokeRequest,
  type PermissionMode,
  type SessionCloseRequest,
  type SessionWarmRequest,
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';
import { spawnSafeProcess, type RunningProcess } from './process.js';
import {
  BinaryCache,
  resolveAgentExecutable,
  supportsClaudeDuplexStreamJson,
  type ResolvedExecutable,
} from './runtime/resolve-bin.js';
import { createBuiltinAdapters, createCustomAdapters } from './runtime/adapters.js';
import type { AgentAdapter, NormalizedRunRequest } from './runtime/types.js';
import { ClaudeDuplexTransport } from './runtime/claude.js';
import { AcpWorkerTransport, getAcpLaunchArgs, supportsAcpFlag } from './runtime/acp.js';
import {
  CodexAppServerPool,
  CodexAppServerTransport,
  supportsCodexAppServer,
} from './runtime/codex-app-server.js';
import { WorktreeError, WorktreeManager } from './worktrees.js';
import {
  LockfileStore,
  SESSION_KEY_RE,
  assertNoSymlinkInSubpath,
  deriveSessionKey,
  listAllowedWorkspaces,
  loadHostConfig,
  resolveAgentlinkHome,
  resolveAllowedWorkspaceAsync,
  type HostConfig,
  type LockedMcpRecord,
  type LockedSkillRecord,
} from './security.js';
import { SkillError, SkillManager, type SkillRemoveRequest, type SkillSyncRequest } from './skills.js';
import {
  McpError,
  McpManager,
  buildJsonMcpConfigFromSpecs,
  type McpRegisterRequest,
  type McpRemoveRequest,
} from './mcp.js';
import { SessionStore } from './sessions.js';
import { RunScheduler, SchedulerError, type SchedulerLease } from './scheduler.js';
import type { RotatingLogger } from './logger.js';
import { DeltaCoalescer } from './coalescer.js';
import {
  WorkerPool,
  computeWorkerFingerprint,
  hashMcpConfig,
  type WorkerTransport,
  type WorkerTurnOutcome,
} from './runtime/worker-pool.js';
import {
  KeystoreError,
  createDefaultKeyProtector,
  decodeDekBase64,
  decodeWrappedKeyBase64,
  normalizeVaultOrigin,
  vaultLabelForOrigin,
  type KeyProtector,
} from './keystore.js';

export const HOST_VERSION = '0.2.0';

export interface HostRouterOptions {
  config?: HostConfig;
  engine?: CoreEngine;
  adapters?: AgentAdapter[];
  agentlinkHome?: string;
  homeDir?: string;
  lockfile?: LockfileStore;
  sessionStore?: SessionStore;
  skillManager?: SkillManager;
  mcpManager?: McpManager;
  keyProtector?: KeyProtector;
  worktreeManager?: WorktreeManager;
  codexServerPool?: CodexAppServerPool;
  logger?: RotatingLogger;
  send: (id: string, message: HostOutboundMessage) => void;
  spawnFn?: typeof spawnSafeProcess;
  resolveExecFn?: typeof resolveAgentExecutable;
  resolveExecAsyncFn?: (
    commandName: string,
    options?: { refresh?: boolean },
  ) => Promise<ResolvedExecutable | null>;
  createWarmTransportFn?: (params: {
    agentId: string;
    originKey?: string;
    resolved: ResolvedExecutable;
    req: NormalizedRunRequest;
    mcpSpecs: McpServerSpec[];
    resumeAgentSessionId?: string;
  }) => Promise<WorkerTransport | null>;
  binaryCache?: BinaryCache;
}

export class NativeHostRouter {
  private readonly agentlinkHome: string;
  private readonly config: HostConfig;
  private readonly engine: CoreEngine;
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly sessionStore: SessionStore;
  private readonly skillManager: SkillManager;
  private readonly mcpManager: McpManager;
  private readonly keyProtector: KeyProtector;
  private readonly send: HostRouterOptions['send'];
  private readonly coalescer: DeltaCoalescer;
  private readonly spawnFn: typeof spawnSafeProcess;
  private readonly binaryCache: BinaryCache;
  private readonly resolveExecAsync: (
    commandName: string,
    options?: { refresh?: boolean },
  ) => Promise<ResolvedExecutable | null>;
  private readonly useWarmWorkers: boolean;
  private readonly createWarmTransport: NonNullable<HostRouterOptions['createWarmTransportFn']>;
  private readonly activeRuns = new Map<string, RunningProcess>();
  private readonly activeWarmRuns = new Map<
    string,
    { transport: WorkerTransport; hostReqId: string; sessionKey: string; originKey?: string }
  >();
  private readonly activeRunMeta = new Map<string, { originKey?: string; sessionKey: string; hostReqId: string }>();
  private readonly scheduler: RunScheduler;
  protected readonly workerPool: WorkerPool;
  protected readonly codexServerPool: CodexAppServerPool;
  protected readonly worktreeManager: WorktreeManager;
  private readonly logger?: RotatingLogger;
  private readonly pendingHostReqIds = new Set<string>();
  private readonly cancelledHostReqIds = new Set<string>();
  private pendingRunReservations = 0;
  private mutationQueue: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.mutationQueue.then(() => fn(), () => fn());
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(options: HostRouterOptions) {
    const agentlinkHome = options.agentlinkHome ?? resolveAgentlinkHome();
    this.agentlinkHome = agentlinkHome;
    this.config = options.config ?? loadHostConfig(process.cwd(), agentlinkHome);
    this.engine = options.engine ?? createTsCoreEngine();
    const lockfile = options.lockfile ?? new LockfileStore(agentlinkHome);
    this.sessionStore = options.sessionStore ?? new SessionStore(agentlinkHome);
    this.skillManager =
      options.skillManager ??
      new SkillManager({
        engine: this.engine,
        lockfile,
        agentlinkHome,
        allowedWorkspaces: this.config.allowedWorkspaces,
        homeDir: options.homeDir,
      });
    this.mcpManager =
      options.mcpManager ??
      new McpManager({
        engine: this.engine,
        lockfile,
        config: this.config,
        homeDir: options.homeDir,
      });
    this.keyProtector = options.keyProtector ?? createDefaultKeyProtector();
    this.scheduler = new RunScheduler({
      maxConcurrentRuns: this.config.maxConcurrentRuns,
      maxConcurrentPerAgent: this.config.maxConcurrentPerAgent,
      maxQueuedRuns: this.config.maxQueuedRuns,
      sameCwdWritePolicy: this.config.sameCwdWritePolicy,
    });
    this.logger = options.logger;
    this.workerPool = new WorkerPool({
      maxWarmWorkers: this.config.maxWarmWorkers,
      workerIdleTtlMs: this.config.workerIdleTtlMs,
      onEvict: (entry, reason) => {
        this.logger?.metric('worker_evict', { agentId: entry.agentId, reason });
      },
    });
    this.codexServerPool = options.codexServerPool ?? new CodexAppServerPool();
    this.worktreeManager = options.worktreeManager ?? new WorktreeManager({ agentlinkHome });
    this.binaryCache = options.binaryCache ?? new BinaryCache();
    const list = options.adapters ?? [
      ...createBuiltinAdapters({ binaryCache: this.binaryCache }),
      ...createCustomAdapters(this.config.customAgents, { binaryCache: this.binaryCache }),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
    this.coalescer = new DeltaCoalescer({
      coalesceMs: this.config.deltaCoalesceMs,
      send: options.send,
    });
    this.send = (id, msg) => this.coalescer.emit(id, msg);
    this.spawnFn = options.spawnFn ?? spawnSafeProcess;
    this.resolveExecAsync =
      options.resolveExecAsyncFn ??
      (options.resolveExecFn
        ? async (commandName) => options.resolveExecFn!(commandName)
        : (commandName, opts) => this.binaryCache.resolve(commandName, opts));
    this.useWarmWorkers =
      Boolean(options.createWarmTransportFn) ||
      (!options.spawnFn && this.config.enablePersistentWorkers !== false && this.workerPool.maxWarmWorkers > 0);
    this.createWarmTransport =
      options.createWarmTransportFn ??
      ((params) => this.defaultCreateWarmTransport(params));
  }

  private async defaultCreateWarmTransport(params: {
    agentId: string;
    originKey?: string;
    resolved: ResolvedExecutable;
    req: NormalizedRunRequest;
    mcpSpecs: McpServerSpec[];
    resumeAgentSessionId?: string;
  }): Promise<WorkerTransport | null> {
    if (this.config.enablePersistentWorkers === false || this.workerPool.maxWarmWorkers === 0) {
      return null;
    }
    const { agentId, originKey, resolved, req, mcpSpecs, resumeAgentSessionId } = params;
    const effectiveReq: NormalizedRunRequest = resumeAgentSessionId
      ? { ...req, agentSessionId: resumeAgentSessionId }
      : req;
    const version = await this.binaryCache.probeVersion(resolved);
    const helpText = await this.binaryCache.probeHelp(resolved, version);

    try {
      if (agentId === 'claude') {
        if (!supportsClaudeDuplexStreamJson(helpText)) return null;
        return ClaudeDuplexTransport.spawn(resolved, effectiveReq);
      }
      if (agentId === 'codex') {
        if (this.config.enableCodexAppServer === false || !supportsCodexAppServer(helpText)) {
          return null;
        }
        const codexOpts = {
          cwd: effectiveReq.cwd,
          model: effectiveReq.model,
          permissionMode: effectiveReq.permissionMode,
          sandboxMode: effectiveReq.codex?.sandboxMode,
          allowUnsafeModes: effectiveReq.allowUnsafeModes,
          agentSessionId: effectiveReq.agentSessionId,
        };
        if (this.config.enableSharedCodexAppServer === true) {
          return await this.codexServerPool.acquireThread({
            originKey,
            resolved,
            options: codexOpts,
          });
        }
        return await CodexAppServerTransport.spawnAndInitialize(resolved, codexOpts);
      }
      if (this.config.enableAcpTransports !== false && supportsAcpFlag(agentId, helpText)) {
        const acpArgs = getAcpLaunchArgs(agentId, helpText);
        if (!acpArgs) return null;
        return await AcpWorkerTransport.spawnAndInitialize(resolved, acpArgs, {
          cwd: effectiveReq.cwd,
          model: effectiveReq.model,
          mcpSpecs,
          agentSessionId: effectiveReq.agentSessionId,
          permissionMode: effectiveReq.permissionMode,
          allowUnsafeModes: effectiveReq.allowUnsafeModes,
        });
      }
    } catch {
      return null;
    }
    return null;
  }

  private computeFingerprintForRequest(
    adapter: AgentAdapter,
    resolved: ResolvedExecutable,
    cwd: string,
    req: Partial<ChatRequest>,
    sessionSpecs: McpServerSpec[],
  ): string {
    const inlineMcp =
      adapter.id === 'claude'
        ? req.claude?.inlineMcpConfig
        : adapter.id === 'copilot'
          ? req.copilot?.additionalMcpConfig
          : undefined;
    const mcpConfigHash =
      sessionSpecs.length > 0 || inlineMcp
        ? hashMcpConfig(buildJsonMcpConfigFromSpecs(sessionSpecs, inlineMcp))
        : undefined;
    const structuralOptions: Record<string, unknown> = {};
    if (adapter.id === 'claude' && req.claude) {
      const { permissionModeOverride: _pm, ...rest } = req.claude;
      Object.assign(structuralOptions, rest);
    } else if (adapter.id === 'codex' && req.codex) {
      Object.assign(structuralOptions, req.codex);
    } else if (adapter.id === 'copilot' && req.copilot) {
      Object.assign(structuralOptions, req.copilot);
    } else if (adapter.id === 'gemini' && req.gemini) {
      Object.assign(structuralOptions, req.gemini);
    } else if (adapter.id === 'opencode' && req.opencode) {
      Object.assign(structuralOptions, req.opencode);
    } else if (adapter.id === 'cursor' && req.cursor) {
      Object.assign(structuralOptions, req.cursor);
    } else if (adapter.id === 'kiro' && req.kiro) {
      Object.assign(structuralOptions, req.kiro);
    } else if (adapter.id === 'grok' && req.grok) {
      Object.assign(structuralOptions, req.grok);
    }
    return computeWorkerFingerprint({
      agentId: adapter.id,
      executable: resolved.executable,
      baseArgs: resolved.baseArgs,
      cwd,
      allowUnsafeModes: this.config.allowUnsafeModes,
      structuralOptions,
      mcpConfigHash,
    });
  }

  get activeRunCount(): number {
    return this.activeRuns.size + this.activeWarmRuns.size;
  }

  get queuedRunCount(): number {
    return this.scheduler.queuedCount;
  }

  get warmWorkerCount(): number {
    return this.workerPool.size;
  }

  cancelAll(): void {
    for (const run of this.activeRuns.values()) {
      run.cancel();
    }
    for (const [runId, warm] of this.activeWarmRuns.entries()) {
      void warm.transport.cancelTurn(runId);
    }
    this.activeRuns.clear();
    this.activeWarmRuns.clear();
    this.activeRunMeta.clear();
    this.scheduler.cancelAll();
    void this.workerPool.closeAll('shutdown');
    void this.codexServerPool.closeAll();
    for (const hostReqId of this.pendingHostReqIds) {
      this.cancelledHostReqIds.add(hostReqId);
    }
  }

  flush(): Promise<void> {
    this.coalescer.flush();
    return this.sessionStore.flush();
  }

  async shutdown(): Promise<void> {
    this.cancelAll();
    await Promise.allSettled([
      this.workerPool.closeAll('shutdown'),
      this.codexServerPool.closeAll(),
      this.flush(),
    ]);
  }

  private async writeEphemeralMcpConfig(
    sessionKey: string,
    specs: McpServerSpec[],
    inlineConfig?: Record<string, unknown>,
  ): Promise<string> {
    if (!SESSION_KEY_RE.test(sessionKey)) {
      throw new Error(`Invalid sessionKey '${sessionKey}'`);
    }
    const sessionsRoot = path.join(this.agentlinkHome, 'sessions');
    const sessionDir = path.join(sessionsRoot, sessionKey);
    assertNoSymlinkInSubpath(sessionDir, sessionsRoot);
    await fs.promises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const mcpFilePath = path.join(sessionDir, 'mcp.json');
    assertNoSymlinkInSubpath(mcpFilePath, sessionDir);
    const merged = buildJsonMcpConfigFromSpecs(specs, inlineConfig);
    await fs.promises.writeFile(mcpFilePath, JSON.stringify(merged, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      await fs.promises.chmod(mcpFilePath, 0o600);
    }
    return mcpFilePath;
  }

  private redactSkillRecordForOrigin(record: LockedSkillRecord, originKey?: string): LockedSkillRecord {
    if (!originKey || record.scope !== 'session' || !record.sessionId) return record;
    const prefix = `${originKey}__`;
    if (!record.sessionId.startsWith(prefix)) return record;
    return { ...record, sessionId: record.sessionId.slice(prefix.length) };
  }

  private redactMcpRecordForOrigin(record: LockedMcpRecord, originKey?: string): LockedMcpRecord {
    if (!originKey || !record.sessionKey) return record;
    const { sessionKey: _internal, ...rest } = record;
    return rest;
  }

  async handleMessage(raw: unknown): Promise<void> {
    if (!isRequestEnvelope(raw)) {
      const id =
        typeof raw === 'object' && raw !== null && 'id' in raw && typeof raw.id === 'string'
          ? raw.id
          : 'unknown';
      this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Malformed request envelope')));
      return;
    }

    const { id, type, payload, originKey } = raw;

    switch (type) {
      case 'ping':
        this.send(id, makeResponse(id, { ok: true, protocol: PROTOCOL_VERSION }));
        return;

      case 'health': {
        const info: HealthInfo = {
          ok: true,
          protocol: PROTOCOL_VERSION,
          version: HOST_VERSION,
          platform: process.platform,
          arch: process.arch,
          engine: this.engine.kind,
          activeRuns: this.activeRunCount,
          queuedRuns: this.scheduler.queuedCount,
          warmWorkers: this.workerPool.size,
          maxConcurrentRuns: this.scheduler.maxConcurrentRuns,
          maxWarmWorkers: this.workerPool.maxWarmWorkers,
        };
        this.send(id, makeResponse(id, info));
        return;
      }

      case 'agents.list': {
        const listReq = payload as { refresh?: unknown } | undefined;
        const detectOpts = listReq?.refresh === true ? { refresh: true } : undefined;
        const results = await Promise.allSettled(
          Array.from(this.adapters.values(), (adapter) => adapter.detect(detectOpts)),
        );
        const detected: AgentInfo[] = [];
        for (const res of results) {
          if (res.status === 'fulfilled' && res.value) {
            detected.push(res.value);
          }
        }
        this.send(id, makeResponse(id, { agents: detected }));
        return;
      }

      case 'workspaces.list': {
        const workspaces = listAllowedWorkspaces(this.config.allowedWorkspaces);
        this.send(id, makeResponse(id, { workspaces }));
        return;
      }

      case 'run.cancel': {
        const req = payload as Partial<CancelRequest> | undefined;
        if (!req?.runId && !req?.requestId) {
          this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing runId or requestId')));
          return;
        }
        if (req.runId) {
          const run = this.activeRuns.get(req.runId);
          if (run) {
            run.cancel();
            this.send(id, makeResponse(id, { cancelled: true, runId: req.runId }));
            return;
          }
          const warm = this.activeWarmRuns.get(req.runId);
          if (warm) {
            void warm.transport.cancelTurn(req.runId);
            this.send(id, makeResponse(id, { cancelled: true, runId: req.runId }));
            return;
          }
          const queued = this.scheduler.cancel({ runId: req.runId });
          if (queued.cancelled) {
            this.send(id, makeResponse(id, { cancelled: true, runId: req.runId }));
            return;
          }
          if (!req.requestId) {
            this.send(id, makeResponse(id, { cancelled: false, runId: req.runId }));
            return;
          }
        }
        if (req.requestId) {
          for (const [runId, meta] of this.activeRunMeta.entries()) {
            if (meta.hostReqId === req.requestId) {
              const run = this.activeRuns.get(runId);
              if (run) {
                run.cancel();
                this.send(id, makeResponse(id, { cancelled: true, runId, requestId: req.requestId }));
                return;
              }
              const warm = this.activeWarmRuns.get(runId);
              if (warm) {
                void warm.transport.cancelTurn(runId);
                this.send(id, makeResponse(id, { cancelled: true, runId, requestId: req.requestId }));
                return;
              }
            }
          }
          const queued = this.scheduler.cancel({ requestId: req.requestId });
          if (queued.cancelled) {
            this.send(id, makeResponse(id, { cancelled: true, ...(queued.runId ? { runId: queued.runId } : {}), requestId: req.requestId }));
            return;
          }
          if (this.pendingHostReqIds.has(req.requestId)) {
            this.cancelledHostReqIds.add(req.requestId);
            this.send(id, makeResponse(id, { cancelled: true, requestId: req.requestId }));
            return;
          }
          this.send(id, makeResponse(id, { cancelled: false, requestId: req.requestId }));
          return;
        }
        return;
      }

      case 'chat.stream':
        await this.handleChatStream(id, payload as Partial<ChatRequest> | undefined, originKey);
        return;

      case 'session.warm':
        await this.handleSessionWarm(id, payload as Partial<SessionWarmRequest> | undefined, originKey);
        return;

      case 'session.close':
        await this.handleSessionClose(id, payload as Partial<SessionCloseRequest> | undefined, originKey);
        return;

      case 'origin.revoke': {
        const req = payload as Partial<OriginRevokeRequest> | undefined;
        if (!req?.originKey || !ORIGIN_KEY_RE.test(req.originKey)) {
          this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Valid originKey is required')));
          return;
        }
        let cancelledRuns = this.scheduler.cancelByOrigin(req.originKey).length;
        for (const [runId, meta] of this.activeRunMeta.entries()) {
          if (meta.originKey === req.originKey) {
            const run = this.activeRuns.get(runId);
            if (run) {
              run.cancel();
              cancelledRuns += 1;
            }
            const warm = this.activeWarmRuns.get(runId);
            if (warm) {
              void warm.transport.cancelTurn(runId);
              cancelledRuns += 1;
            }
          }
        }
        await this.workerPool.evictByOrigin(req.originKey);
        await this.codexServerPool.evictByOrigin(req.originKey);
        await this.worktreeManager.removeByOrigin(req.originKey);
        await this.runSerialized(() => {
          this.mcpManager.clearOrigin(req.originKey!);
          this.skillManager.cleanupOriginSkills(req.originKey!);
        });
        this.send(id, makeResponse(id, { revoked: true, originKey: req.originKey, cancelledRuns }));
        return;
      }

      case 'skills.list':
        await this.runSerialized(() => {
          const all = this.skillManager.list();
          const filtered = originKey
            ? all
                .filter((s) => s.scope !== 'session' || Boolean(s.sessionId?.startsWith(`${originKey}__`)))
                .map((s) => this.redactSkillRecordForOrigin(s, originKey))
            : all;
          this.send(id, makeResponse(id, { skills: filtered }));
        });
        return;

      case 'skills.sync':
        await this.runSerialized(async () => {
          try {
            const syncReq = payload as SkillSyncRequest | undefined;
            if (!syncReq?.bundle) {
              this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing skill bundle')));
              return;
            }
            let effectiveReq: SkillSyncRequest = syncReq;
            if (syncReq.bundle.scope === 'session') {
              const rawSessionId = syncReq.sessionId || `s_${crypto.randomBytes(6).toString('hex')}`;
              let sessionKey: string;
              try {
                sessionKey = deriveSessionKey(originKey, rawSessionId);
              } catch (err) {
                this.send(
                  id,
                  makeErrorResponse(id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid sessionId')),
                );
                return;
              }
              effectiveReq = { ...syncReq, sessionId: sessionKey };
            }
            const result = await this.skillManager.sync(effectiveReq);
            this.send(
              id,
              makeResponse(id, {
                ...result,
                record: this.redactSkillRecordForOrigin(result.record, originKey),
              }),
            );
          } catch (err) {
            if (err instanceof SkillError) {
              this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
            } else {
              this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : String(err))));
            }
          }
        });
        return;

      case 'skills.remove':
        await this.runSerialized(() => {
          try {
            const rmReq = payload as (SkillRemoveRequest & { sessionId?: string }) | undefined;
            if (!rmReq?.id) {
              this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing skill id')));
              return;
            }
            let effectiveRm: SkillRemoveRequest = rmReq;
            if (originKey) {
              if (rmReq.scope === 'session') {
                const rawSid = rmReq.sessionId;
                const match = this.skillManager.list().find(
                  (s) =>
                    s.id === rmReq.id &&
                    s.scope === 'session' &&
                    (rmReq.agentId ? s.agentId === rmReq.agentId : true) &&
                    Boolean(s.sessionId?.startsWith(`${originKey}__`)) &&
                    (!rawSid || s.sessionId === `${originKey}__${rawSid}`),
                );
                if (!match) {
                  this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Skill '${rmReq.id}' is not managed by AgentLink`)));
                  return;
                }
                effectiveRm = { ...rmReq, sessionKey: match.sessionId };
              }
            }
            const result = this.skillManager.remove(effectiveRm);
            this.send(id, makeResponse(id, result));
          } catch (err) {
            if (err instanceof SkillError) {
              this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
            } else {
              this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : String(err))));
            }
          }
        });
        return;

      case 'mcp.list':
        await this.runSerialized(() => {
          const all = this.mcpManager.list();
          const filtered = originKey
            ? all
                .filter((m) => m.scope !== 'session' || Boolean(m.sessionKey?.startsWith(`${originKey}__`)))
                .map((m) => this.redactMcpRecordForOrigin(m, originKey))
            : all;
          this.send(id, makeResponse(id, { servers: filtered }));
        });
        return;

      case 'mcp.register':
        await this.runSerialized(() => {
          try {
            const regReq = payload as McpRegisterRequest | undefined;
            if (!regReq?.spec) {
              this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing MCP server spec')));
              return;
            }
            let effectiveReq: McpRegisterRequest = regReq;
            if (regReq.spec.scope === 'session') {
              const rawSessionId = regReq.sessionId || 'default';
              let sessionKey: string;
              try {
                sessionKey = deriveSessionKey(originKey, rawSessionId);
              } catch (err) {
                this.send(
                  id,
                  makeErrorResponse(id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid sessionId')),
                );
                return;
              }
              effectiveReq = { ...regReq, sessionId: sessionKey };
            }
            const result = this.mcpManager.register(effectiveReq);
            this.send(
              id,
              makeResponse(id, {
                ...result,
                record: this.redactMcpRecordForOrigin(result.record, originKey),
              }),
            );
          } catch (err) {
            if (err instanceof McpError) {
              this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
            } else {
              this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : String(err))));
            }
          }
        });
        return;

      case 'mcp.remove':
        await this.runSerialized(() => {
          try {
            const rmReq = payload as (McpRemoveRequest & { sessionId?: string }) | undefined;
            if (!rmReq?.name) {
              this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing MCP server name')));
              return;
            }
            let effectiveRm: McpRemoveRequest = rmReq;
            if (originKey && rmReq.scope === 'session') {
              const rawSid = rmReq.sessionId;
              const match = this.mcpManager.list().find(
                (m) =>
                  m.name === rmReq.name &&
                  m.scope === 'session' &&
                  (rmReq.agentId ? m.agentId === rmReq.agentId : true) &&
                  Boolean(m.sessionKey?.startsWith(`${originKey}__`)) &&
                  (!rawSid || m.sessionKey === `${originKey}__${rawSid}`),
              );
              if (!match) {
                this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `MCP server '${rmReq.name}' is not managed by AgentLink`)));
                return;
              }
              effectiveRm = { ...rmReq, sessionKey: match.sessionKey };
            }
            const result = this.mcpManager.remove(effectiveRm);
            this.send(id, makeResponse(id, result));
          } catch (err) {
            if (err instanceof McpError) {
              this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
            } else {
              this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : String(err))));
            }
          }
        });
        return;

      case 'vault.wrapKey':
        await this.handleVaultWrapKey(id, payload);
        return;

      case 'vault.unwrapKey':
        await this.handleVaultUnwrapKey(id, payload);
        return;

      default:
        this.send(id, makeErrorResponse(id, makeError('UNKNOWN_OP', `Unknown operation '${type}'`)));
    }
  }

  private async handleSessionWarm(
    id: string,
    req: Partial<SessionWarmRequest> | undefined,
    originKey?: string,
  ): Promise<void> {
    if (!req?.agentId) {
      this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'agentId is required')));
      return;
    }
    const adapter = this.adapters.get(req.agentId);
    if (!adapter) {
      this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Unknown agent '${req.agentId}'`)));
      return;
    }

    const sessionId = req.sessionId || `s_${crypto.randomBytes(6).toString('hex')}`;
    let sessionKey: string;
    try {
      sessionKey = deriveSessionKey(originKey, sessionId);
    } catch (err) {
      this.send(
        id,
        makeErrorResponse(id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid sessionId')),
      );
      return;
    }

    let cwd: string;
    try {
      cwd = await resolveAllowedWorkspaceAsync(req.cwd, this.config.allowedWorkspaces);
    } catch (err) {
      this.send(
        id,
        makeErrorResponse(id, makeError('PATH_REJECTED', err instanceof Error ? err.message : 'Invalid workspace')),
      );
      return;
    }

    if (req.isolateWorktree) {
      try {
        const wt = await this.worktreeManager.ensureWorktree(sessionKey, cwd);
        cwd = wt.cwd;
      } catch (err) {
        const code = err instanceof WorktreeError ? err.code : 'EXEC_FAILED';
        this.send(
          id,
          makeErrorResponse(id, makeError(code, err instanceof Error ? err.message : 'Failed to isolate worktree')),
        );
        return;
      }
    }

    const resolved = await this.resolveExecAsync(adapter.command);
    if (!resolved) {
      this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Agent '${adapter.id}' is not installed`)));
      return;
    }

    if (!this.useWarmWorkers) {
      this.send(id, makeResponse(id, { warmed: false, sessionId, transport: 'none' }));
      return;
    }

    const existing = this.sessionStore.get(sessionKey);
    const permissionMode: PermissionMode =
      req.permissionMode === 'workspace-write' || req.permissionMode === 'default'
        ? req.permissionMode
        : 'read-only';
    const sessionSpecs = this.mcpManager.getSessionSpecs(sessionKey);
    const sessionSkillsDir = this.skillManager.getSessionSkillsDir(sessionKey) ?? undefined;
    let mcpConfigFile: string | undefined;
    let mcpOwnedByWorker = false;
    let claudeOpts = req.claude;
    let copilotOpts = req.copilot;

    try {
      if (adapter.id === 'claude' && (sessionSpecs.length > 0 || req.claude?.inlineMcpConfig)) {
        mcpConfigFile = await this.writeEphemeralMcpConfig(sessionKey, sessionSpecs, req.claude?.inlineMcpConfig);
        if (claudeOpts?.inlineMcpConfig) {
          const { inlineMcpConfig: _removed, ...restClaude } = claudeOpts;
          claudeOpts = restClaude;
        }
      } else if (adapter.id === 'copilot' && (sessionSpecs.length > 0 || req.copilot?.additionalMcpConfig)) {
        mcpConfigFile = await this.writeEphemeralMcpConfig(sessionKey, sessionSpecs, req.copilot?.additionalMcpConfig);
        if (copilotOpts?.additionalMcpConfig) {
          const { additionalMcpConfig: _removed, ...restCopilot } = copilotOpts;
          copilotOpts = restCopilot;
        }
      }

      const normReq: NormalizedRunRequest = {
        runId: `warm_${crypto.randomBytes(4).toString('hex')}`,
        sessionId,
        agentSessionId: existing?.agentSessionId,
        prompt: '',
        cwd,
        model: req.model,
        permissionMode,
        allowUnsafeModes: this.config.allowUnsafeModes,
        ...(mcpConfigFile ? { mcpConfigFile } : {}),
        ...(sessionSkillsDir ? { sessionSkillsDir } : {}),
        claude: claudeOpts,
        codex: req.codex,
        copilot: copilotOpts,
        opencode: req.opencode,
        gemini: req.gemini,
        cursor: req.cursor,
        kiro: req.kiro,
        grok: req.grok,
      };

      const fingerprint = this.computeFingerprintForRequest(adapter, resolved, cwd, req, sessionSpecs);
      const acquired = await this.workerPool.acquireOrCreate({
        sessionKey,
        ...(originKey ? { originKey } : {}),
        agentId: adapter.id,
        fingerprint,
        agentSessionId: existing?.agentSessionId,
        dynamicConfig: { permissionMode, model: req.model },
        cleanupPaths: mcpConfigFile ? [mcpConfigFile] : [],
        initialState: 'idle',
        createTransport: async (resumeAgentSessionId) => {
          const t = await this.createWarmTransport({
            agentId: adapter.id,
            ...(originKey ? { originKey } : {}),
            resolved,
            req: normReq,
            mcpSpecs: sessionSpecs,
            resumeAgentSessionId,
          });
          if (t && mcpConfigFile) mcpOwnedByWorker = true;
          return t;
        },
      });

      if (!acquired) {
        this.send(id, makeResponse(id, { warmed: false, sessionId, transport: 'none' }));
        return;
      }

      this.send(id, makeResponse(id, { warmed: true, sessionId, transport: acquired.entry.transport.kind }));
    } finally {
      if (mcpConfigFile && !mcpOwnedByWorker) {
        await fs.promises.rm(mcpConfigFile, { force: true }).catch(() => {});
      }
    }
  }

  private async handleSessionClose(
    id: string,
    req: Partial<SessionCloseRequest> | undefined,
    originKey?: string,
  ): Promise<void> {
    if (!req?.sessionId) {
      this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'sessionId is required')));
      return;
    }
    let sessionKey: string;
    try {
      sessionKey = deriveSessionKey(originKey, req.sessionId);
    } catch (err) {
      this.send(
        id,
        makeErrorResponse(id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid sessionId')),
      );
      return;
    }

    const closed = await this.workerPool.closeSession(sessionKey);
    await this.worktreeManager.removeWorktree(sessionKey);
    await this.runSerialized(() => {
      this.mcpManager.clearSession(sessionKey);
      this.skillManager.cleanupSessionSkills(sessionKey);
    });
    this.send(id, makeResponse(id, { closed, sessionId: req.sessionId }));
  }

  private async handleChatStream(
    id: string,
    req: Partial<ChatRequest> | undefined,
    originKey?: string,
  ): Promise<void> {
    if (!req?.agentId || typeof req.prompt !== 'string' || !req.prompt.trim()) {
      this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'agentId and non-empty prompt are required')));
      return;
    }

    if (Buffer.byteLength(req.prompt, 'utf8') > MAX_PROMPT_BYTES) {
      this.send(id, makeErrorResponse(id, makeError('SIZE_LIMIT', `Prompt exceeds ${MAX_PROMPT_BYTES} bytes`)));
      return;
    }

    if (
      this.scheduler.maxQueuedRuns === 0 &&
      this.activeRuns.size + this.pendingRunReservations >= this.scheduler.maxConcurrentRuns
    ) {
      this.send(
        id,
        makeErrorResponse(
          id,
          makeError('CONCURRENCY_LIMIT', `Max concurrent runs (${this.scheduler.maxConcurrentRuns}) reached`, true),
        ),
      );
      return;
    }

    const adapter = this.adapters.get(req.agentId);
    if (!adapter) {
      this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Unknown agent '${req.agentId}'`)));
      return;
    }

    const sessionId = req.sessionId || `s_${crypto.randomBytes(6).toString('hex')}`;
    let sessionKey: string;
    try {
      sessionKey = deriveSessionKey(originKey, sessionId);
    } catch (err) {
      this.send(
        id,
        makeErrorResponse(id, makeError('INVALID_REQUEST', err instanceof Error ? err.message : 'Invalid sessionId')),
      );
      return;
    }

    // Reserve session lock synchronously before any async I/O.
    if (!this.scheduler.tryReserveSession(sessionKey)) {
      this.send(
        id,
        makeErrorResponse(
          id,
          makeError('CONCURRENCY_LIMIT', `Session '${sessionId}' already has an active run`, true),
        ),
      );
      return;
    }

    this.pendingRunReservations += 1;
    this.pendingHostReqIds.add(id);
    let promoted = false;
    let lease: SchedulerLease | undefined;
    let proc: RunningProcess;
    let runId = `r_${crypto.randomBytes(6).toString('hex')}`;
    let cwd: string;
    let emit: (event: AgentStreamEvent) => void;
    let startMs: number;
    let queueWaitMs = 0;
    let ttftMs: number | undefined;
    let mcpConfigFile: string | undefined;
    let mcpOwnedByWorker = false;
    let warmHandled = false;

    try {
      try {
        cwd = await resolveAllowedWorkspaceAsync(req.cwd, this.config.allowedWorkspaces);
      } catch (err) {
        this.send(
          id,
          makeErrorResponse(id, makeError('PATH_REJECTED', err instanceof Error ? err.message : 'Invalid workspace')),
        );
        return;
      }

      if (req.isolateWorktree) {
        try {
          const wt = await this.worktreeManager.ensureWorktree(sessionKey, cwd);
          cwd = wt.cwd;
        } catch (err) {
          const code = err instanceof WorktreeError ? err.code : 'EXEC_FAILED';
          this.send(
            id,
            makeErrorResponse(id, makeError(code, err instanceof Error ? err.message : 'Failed to isolate worktree')),
          );
          return;
        }
      }

      if (this.cancelledHostReqIds.has(id)) {
        this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' } });
        this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
        this.send(id, makeResponse(id, { runId, sessionId, exitCode: 1, durationMs: 0 }));
        return;
      }

      const resolved = await this.resolveExecAsync(adapter.command);
      if (!resolved) {
        this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Agent '${adapter.id}' is not installed`)));
        return;
      }

      if (this.cancelledHostReqIds.has(id)) {
        this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' } });
        this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
        this.send(id, makeResponse(id, { runId, sessionId, exitCode: 1, durationMs: 0 }));
        return;
      }

      const permissionMode: PermissionMode =
        req.permissionMode === 'workspace-write' || req.permissionMode === 'default'
          ? req.permissionMode
          : 'read-only';

      const normalizedReqForMut: Partial<ChatRequest> = { ...req, permissionMode };
      const isMutating = adapter.isMutating
        ? adapter.isMutating(normalizedReqForMut, this.config.allowUnsafeModes)
        : permissionMode !== 'read-only';

      const queueStartMs = Date.now();
      try {
        lease = await this.scheduler.acquire(
          {
            runId,
            hostReqId: id,
            sessionKey,
            ...(originKey ? { originKey } : {}),
            agentId: adapter.id,
            cwd,
            isMutating,
            onQueued: (position, reason) => {
              this.send(id, {
                id,
                kind: 'event',
                event: { type: 'run_queued', runId, sessionId, position, reason },
              });
            },
          },
          { sessionPreReserved: true },
        );
        queueWaitMs = Date.now() - queueStartMs;
      } catch (err) {
        if (err instanceof SchedulerError && err.code === 'USER_CANCELLED') {
          this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: err.message } });
          this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
          this.send(id, makeResponse(id, { runId, sessionId, exitCode: 1, durationMs: 0 }));
          return;
        }
        const code = err instanceof SchedulerError ? err.code : 'CONCURRENCY_LIMIT';
        const message = err instanceof Error ? err.message : 'Unable to schedule run';
        this.send(id, makeErrorResponse(id, makeError(code, message, true)));
        return;
      }

      if (this.cancelledHostReqIds.has(id)) {
        this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' } });
        this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
        this.send(id, makeResponse(id, { runId, sessionId, exitCode: 1, durationMs: 0 }));
        return;
      }

      const existing = this.sessionStore.get(sessionKey);

      const promptWithContext = req.context
        ? `[Context: ${JSON.stringify(req.context)}]\n\n${req.prompt}`
        : req.prompt;

      const sessionSpecs = this.mcpManager.getSessionSpecs(sessionKey);
      const sessionSkillsDir = this.skillManager.getSessionSkillsDir(sessionKey) ?? undefined;
      let claudeOpts = req.claude;
      let copilotOpts = req.copilot;

      if (adapter.id === 'claude' && (sessionSpecs.length > 0 || req.claude?.inlineMcpConfig)) {
        mcpConfigFile = await this.writeEphemeralMcpConfig(sessionKey, sessionSpecs, req.claude?.inlineMcpConfig);
        if (claudeOpts?.inlineMcpConfig) {
          const { inlineMcpConfig: _removed, ...restClaude } = claudeOpts;
          claudeOpts = restClaude;
        }
      } else if (adapter.id === 'copilot' && (sessionSpecs.length > 0 || req.copilot?.additionalMcpConfig)) {
        mcpConfigFile = await this.writeEphemeralMcpConfig(sessionKey, sessionSpecs, req.copilot?.additionalMcpConfig);
        if (copilotOpts?.additionalMcpConfig) {
          const { additionalMcpConfig: _removed, ...restCopilot } = copilotOpts;
          copilotOpts = restCopilot;
        }
      }

      const normReq: NormalizedRunRequest = {
        runId,
        sessionId,
        agentSessionId: existing?.agentSessionId,
        prompt: promptWithContext,
        cwd,
        model: req.model,
        permissionMode,
        allowUnsafeModes: this.config.allowUnsafeModes,
        ...(mcpConfigFile ? { mcpConfigFile } : {}),
        ...(sessionSkillsDir ? { sessionSkillsDir } : {}),
        claude: claudeOpts,
        codex: req.codex,
        copilot: copilotOpts,
        opencode: req.opencode,
        gemini: req.gemini,
        agy: req.agy,
        cursor: req.cursor,
        kiro: req.kiro,
        grok: req.grok,
      };

      emit = (event: AgentStreamEvent) => {
        if (ttftMs === undefined && (event.type === 'delta' || event.type === 'thinking')) {
          ttftMs = Date.now() - startMs;
        }
        if (event.type === 'session') {
          this.sessionStore.upsert({
            sessionId: sessionKey,
            agentId: adapter.id,
            agentSessionId: event.agentSessionId,
            cwd,
            skillIds: req.skillIds,
            mcpNames: req.mcpNames,
          });
        }
        this.send(id, { id, kind: 'event', event });
      };

      startMs = Date.now();

      this.sessionStore.upsert({
        sessionId: sessionKey,
        agentId: adapter.id,
        agentSessionId: existing?.agentSessionId,
        cwd,
        skillIds: req.skillIds,
        mcpNames: req.mcpNames,
      });

      if (this.useWarmWorkers) {
        const fingerprint = this.computeFingerprintForRequest(adapter, resolved, cwd, req, sessionSpecs);
        const acquired = await this.workerPool.acquireOrCreate({
          sessionKey,
          ...(originKey ? { originKey } : {}),
          agentId: adapter.id,
          fingerprint,
          agentSessionId: existing?.agentSessionId,
          dynamicConfig: { permissionMode, model: req.model },
          cleanupPaths: mcpConfigFile ? [mcpConfigFile] : [],
          initialState: 'busy',
          createTransport: async (resumeAgentSessionId) => {
            const t = await this.createWarmTransport({
              agentId: adapter.id,
              ...(originKey ? { originKey } : {}),
              resolved,
              req: normReq,
              mcpSpecs: sessionSpecs,
              resumeAgentSessionId,
            });
            if (t && mcpConfigFile) mcpOwnedByWorker = true;
            return t;
          },
        });

        if (acquired) {
          warmHandled = true;
          promoted = true;
          this.pendingHostReqIds.delete(id);
          this.cancelledHostReqIds.delete(id);
          this.pendingRunReservations -= 1;
          this.activeWarmRuns.set(runId, {
            transport: acquired.entry.transport,
            hostReqId: id,
            sessionKey,
            ...(originKey ? { originKey } : {}),
          });
          this.activeRunMeta.set(runId, { ...(originKey ? { originKey } : {}), sessionKey, hostReqId: id });
          emit({ type: 'run_started', runId, agentId: adapter.id, sessionId });

          let warmOutcome: WorkerTurnOutcome;
          try {
            warmOutcome = await this.workerPool.executeTurnWithRetry({
              acquired,
              turn: {
                runId,
                sessionId,
                prompt: promptWithContext,
                model: req.model,
                permissionMode,
                timeoutMs: this.config.runTimeoutMs,
                onEvent: emit,
              },
              retryFresh: async (resumeAgentSessionId) => {
                const retryCmd = adapter.buildCommand(resolved, {
                  ...normReq,
                  agentSessionId: resumeAgentSessionId ?? normReq.agentSessionId,
                });
                const retryParser = adapter.createParser(emit, sessionId);
                const retryProc = this.spawnFn({
                  executable: retryCmd.executable,
                  args: retryCmd.args,
                  cwd,
                  stdinText: retryCmd.stdinText,
                  timeoutMs: this.config.runTimeoutMs,
                  onStdoutLine: (line) => retryParser.pushStdoutLine(line),
                  onStderrLine: (line) => retryParser.pushStderrLine(line),
                });
                this.activeWarmRuns.delete(runId);
                this.activeRuns.set(runId, retryProc);
                try {
                  return await retryProc.done;
                } finally {
                  this.activeRuns.delete(runId);
                }
              },
            });
          } finally {
            this.activeWarmRuns.delete(runId);
            this.activeRunMeta.delete(runId);
            lease.release();
          }

          const durationMs = Date.now() - startMs;
          this.logger?.metric('run_complete', {
            agentId: adapter.id,
            warmHit: acquired.hit,
            transport: acquired.entry.transport.kind,
            queueWaitMs,
            ttftMs,
            durationMs,
            exitCode: warmOutcome.exitCode,
          });
          if (warmOutcome.cancelled) {
            emit({ type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' });
          } else if (warmOutcome.timedOut) {
            emit({ type: 'error', code: 'TIMEOUT', message: `Run timed out after ${this.config.runTimeoutMs}ms` });
          } else if (warmOutcome.crashed && warmOutcome.errorMessage) {
            emit({ type: 'error', code: 'EXEC_FAILED', message: warmOutcome.errorMessage });
          }
          emit({ type: 'done', exitCode: warmOutcome.exitCode, durationMs, sessionId });
          this.send(id, makeResponse(id, { runId, sessionId, exitCode: warmOutcome.exitCode, durationMs }));
          return;
        }
      }

      const cmd = adapter.buildCommand(resolved, normReq);
      const parser = adapter.createParser(emit, sessionId);
      emit({ type: 'run_started', runId, agentId: adapter.id, sessionId });

      proc = this.spawnFn({
        executable: cmd.executable,
        args: cmd.args,
        cwd,
        stdinText: cmd.stdinText,
        timeoutMs: this.config.runTimeoutMs,
        onStdoutLine: (line) => parser.pushStdoutLine(line),
        onStderrLine: (line) => parser.pushStderrLine(line),
      });

      this.activeRuns.set(runId, proc);
      this.activeRunMeta.set(runId, { ...(originKey ? { originKey } : {}), sessionKey, hostReqId: id });
      this.pendingHostReqIds.delete(id);
      this.cancelledHostReqIds.delete(id);
      this.pendingRunReservations -= 1;
      promoted = true;
    } finally {
      if (!promoted) {
        this.pendingHostReqIds.delete(id);
        this.cancelledHostReqIds.delete(id);
        this.pendingRunReservations -= 1;
        if (lease) {
          lease.release();
        } else {
          this.scheduler.releaseSessionReservation(sessionKey);
        }
        if (mcpConfigFile && !mcpOwnedByWorker) {
          void fs.promises.rm(mcpConfigFile, { force: true }).catch(() => {});
        }
      }
    }

    if (warmHandled) return;

    let outcome: { exitCode: number; timedOut: boolean; cancelled: boolean };
    try {
      outcome = await proc.done;
    } finally {
      this.activeRuns.delete(runId);
      this.activeRunMeta.delete(runId);
      lease.release();
      if (mcpConfigFile && !mcpOwnedByWorker) {
        await fs.promises.rm(mcpConfigFile, { force: true }).catch(() => {});
      }
    }

    const durationMs = Date.now() - startMs;
    this.logger?.metric('run_complete', {
      agentId: adapter.id,
      warmHit: false,
      transport: 'one-shot',
      queueWaitMs,
      ttftMs,
      durationMs,
      exitCode: outcome.exitCode,
    });
    if (outcome.cancelled) {
      emit({ type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' });
    } else if (outcome.timedOut) {
      emit({ type: 'error', code: 'TIMEOUT', message: `Run timed out after ${this.config.runTimeoutMs}ms` });
    }

    emit({ type: 'done', exitCode: outcome.exitCode, durationMs, sessionId });
    this.send(id, makeResponse(id, { runId, sessionId, exitCode: outcome.exitCode, durationMs }));
  }

  private async handleVaultWrapKey(id: string, payload: unknown): Promise<void> {
    if (!this.keyProtector.available()) {
      this.send(id, makeErrorResponse(id, makeError('KEYSTORE_UNAVAILABLE', `OS keystore '${this.keyProtector.backend}' is unavailable`)));
      return;
    }
    const req = (payload ?? {}) as { origin?: unknown; keyBase64?: unknown };
    const normOrigin = normalizeVaultOrigin(req.origin);
    if (!normOrigin) {
      this.send(id, makeErrorResponse(id, makeError('ORIGIN_DENIED', 'Invalid or disallowed origin for vault key wrapping')));
      return;
    }
    let keyBytes: Uint8Array | undefined;
    try {
      keyBytes = decodeDekBase64(req.keyBase64);
      const wrapped = await this.keyProtector.protect(keyBytes, vaultLabelForOrigin(normOrigin));
      this.send(id, makeResponse(id, { wrappedKeyBase64: Buffer.from(wrapped).toString('base64') }));
    } catch (err) {
      if (err instanceof KeystoreError) {
        this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
      } else {
        this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : 'Vault wrap failed')));
      }
    } finally {
      keyBytes?.fill(0);
    }
  }

  private async handleVaultUnwrapKey(id: string, payload: unknown): Promise<void> {
    if (!this.keyProtector.available()) {
      this.send(id, makeErrorResponse(id, makeError('KEYSTORE_UNAVAILABLE', `OS keystore '${this.keyProtector.backend}' is unavailable`)));
      return;
    }
    const req = (payload ?? {}) as { origin?: unknown; wrappedKeyBase64?: unknown };
    const normOrigin = normalizeVaultOrigin(req.origin);
    if (!normOrigin) {
      this.send(id, makeErrorResponse(id, makeError('ORIGIN_DENIED', 'Invalid or disallowed origin for vault key unwrapping')));
      return;
    }
    let unwrapped: Uint8Array | undefined;
    try {
      const wrapped = decodeWrappedKeyBase64(req.wrappedKeyBase64);
      unwrapped = await this.keyProtector.unprotect(wrapped, vaultLabelForOrigin(normOrigin));
      this.send(id, makeResponse(id, { keyBase64: Buffer.from(unwrapped).toString('base64') }));
    } catch (err) {
      if (err instanceof KeystoreError) {
        this.send(id, makeErrorResponse(id, makeError(err.code, err.message)));
      } else {
        this.send(id, makeErrorResponse(id, makeError('EXEC_FAILED', err instanceof Error ? err.message : 'Vault unwrap failed')));
      }
    } finally {
      unwrapped?.fill(0);
    }
  }
}
