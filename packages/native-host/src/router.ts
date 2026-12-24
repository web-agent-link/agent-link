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
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';
import { spawnSafeProcess, type RunningProcess } from './process.js';
import {
  BinaryCache,
  resolveAgentExecutable,
  type ResolvedExecutable,
} from './runtime/resolve-bin.js';
import { createBuiltinAdapters, createCustomAdapters } from './runtime/adapters.js';
import type { AgentAdapter } from './runtime/types.js';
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
  send: (id: string, message: HostOutboundMessage) => void;
  spawnFn?: typeof spawnSafeProcess;
  resolveExecFn?: typeof resolveAgentExecutable;
  resolveExecAsyncFn?: (
    commandName: string,
    options?: { refresh?: boolean },
  ) => Promise<ResolvedExecutable | null>;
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
  private readonly spawnFn: typeof spawnSafeProcess;
  private readonly binaryCache: BinaryCache;
  private readonly resolveExecAsync: (
    commandName: string,
    options?: { refresh?: boolean },
  ) => Promise<ResolvedExecutable | null>;
  private readonly activeRuns = new Map<string, RunningProcess>();
  private readonly activeRunMeta = new Map<string, { originKey?: string; sessionKey: string; hostReqId: string }>();
  private readonly activeSessions = new Set<string>();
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
    this.binaryCache = options.binaryCache ?? new BinaryCache();
    const list = options.adapters ?? [
      ...createBuiltinAdapters({ binaryCache: this.binaryCache }),
      ...createCustomAdapters(this.config.customAgents, { binaryCache: this.binaryCache }),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
    this.send = options.send;
    this.spawnFn = options.spawnFn ?? spawnSafeProcess;
    this.resolveExecAsync =
      options.resolveExecAsyncFn ??
      (options.resolveExecFn
        ? async (commandName) => options.resolveExecFn!(commandName)
        : (commandName, opts) => this.binaryCache.resolve(commandName, opts));
  }

  get activeRunCount(): number {
    return this.activeRuns.size;
  }

  cancelAll(): void {
    for (const run of this.activeRuns.values()) {
      run.cancel();
    }
    this.activeRuns.clear();
    this.activeRunMeta.clear();
    this.activeSessions.clear();
    for (const hostReqId of this.pendingHostReqIds) {
      this.cancelledHostReqIds.add(hostReqId);
    }
  }

  flush(): Promise<void> {
    return this.sessionStore.flush();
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
          activeRuns: this.activeRuns.size,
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
            }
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

      case 'origin.revoke': {
        const req = payload as Partial<OriginRevokeRequest> | undefined;
        if (!req?.originKey || !ORIGIN_KEY_RE.test(req.originKey)) {
          this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Valid originKey is required')));
          return;
        }
        let cancelledRuns = 0;
        for (const [runId, meta] of this.activeRunMeta.entries()) {
          if (meta.originKey === req.originKey) {
            const run = this.activeRuns.get(runId);
            if (run) {
              run.cancel();
              cancelledRuns += 1;
            }
          }
        }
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

    if (this.activeRuns.size + this.pendingRunReservations >= this.config.maxConcurrentRuns) {
      this.send(
        id,
        makeErrorResponse(
          id,
          makeError('CONCURRENCY_LIMIT', `Max concurrent runs (${this.config.maxConcurrentRuns}) reached`, true),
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

    if (this.activeSessions.has(sessionKey)) {
      this.send(
        id,
        makeErrorResponse(
          id,
          makeError('CONCURRENCY_LIMIT', `Session '${sessionId}' already has an active run`, true),
        ),
      );
      return;
    }

    // Reserve concurrency and session lock synchronously before any async I/O.
    this.pendingRunReservations += 1;
    this.pendingHostReqIds.add(id);
    this.activeSessions.add(sessionKey);
    let promoted = false;
    let proc: RunningProcess;
    let runId: string;
    let cwd: string;
    let emit: (event: AgentStreamEvent) => void;
    let startMs: number;
    let mcpConfigFile: string | undefined;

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

      if (this.cancelledHostReqIds.has(id)) {
        const cancelledRunId = `r_${crypto.randomBytes(6).toString('hex')}`;
        this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' } });
        this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
        this.send(id, makeResponse(id, { runId: cancelledRunId, sessionId, exitCode: 1, durationMs: 0 }));
        return;
      }

      const resolved = await this.resolveExecAsync(adapter.command);
      if (!resolved) {
        this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Agent '${adapter.id}' is not installed`)));
        return;
      }

      if (this.cancelledHostReqIds.has(id)) {
        const cancelledRunId = `r_${crypto.randomBytes(6).toString('hex')}`;
        this.send(id, { id, kind: 'event', event: { type: 'error', code: 'USER_CANCELLED', message: 'Run cancelled by user' } });
        this.send(id, { id, kind: 'event', event: { type: 'done', exitCode: 1, durationMs: 0, sessionId } });
        this.send(id, makeResponse(id, { runId: cancelledRunId, sessionId, exitCode: 1, durationMs: 0 }));
        return;
      }

      const existing = this.sessionStore.get(sessionKey);
      runId = `r_${crypto.randomBytes(6).toString('hex')}`;
      const permissionMode: PermissionMode =
        req.permissionMode === 'workspace-write' || req.permissionMode === 'default'
          ? req.permissionMode
          : 'read-only';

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

      const cmd = adapter.buildCommand(resolved, {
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
      });

      emit = (event: AgentStreamEvent) => {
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

      const parser = adapter.createParser(emit, sessionId);
      startMs = Date.now();

      this.sessionStore.upsert({
        sessionId: sessionKey,
        agentId: adapter.id,
        agentSessionId: existing?.agentSessionId,
        cwd,
        skillIds: req.skillIds,
        mcpNames: req.mcpNames,
      });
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
        this.activeSessions.delete(sessionKey);
        if (mcpConfigFile) {
          void fs.promises.rm(mcpConfigFile, { force: true }).catch(() => {});
        }
      }
    }

    let outcome: { exitCode: number; timedOut: boolean; cancelled: boolean };
    try {
      outcome = await proc.done;
    } finally {
      this.activeRuns.delete(runId);
      this.activeRunMeta.delete(runId);
      this.activeSessions.delete(sessionKey);
      if (mcpConfigFile) {
        await fs.promises.rm(mcpConfigFile, { force: true }).catch(() => {});
      }
    }

    const durationMs = Date.now() - startMs;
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
