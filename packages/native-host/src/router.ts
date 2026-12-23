import crypto from 'node:crypto';
import {
  MAX_PROMPT_BYTES,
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
  type PermissionMode,
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';
import { spawnSafeProcess, type RunningProcess } from './process.js';
import { resolveAgentExecutable } from './runtime/resolve-bin.js';
import { createBuiltinAdapters, createCustomAdapters } from './runtime/adapters.js';
import type { AgentAdapter } from './runtime/types.js';
import {
  LockfileStore,
  listAllowedWorkspaces,
  loadHostConfig,
  resolveAgentlinkHome,
  resolveAllowedWorkspace,
  type HostConfig,
} from './security.js';
import { SkillError, SkillManager, type SkillRemoveRequest, type SkillSyncRequest } from './skills.js';
import { McpError, McpManager, type McpRegisterRequest, type McpRemoveRequest } from './mcp.js';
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
}

export class NativeHostRouter {
  private readonly config: HostConfig;
  private readonly engine: CoreEngine;
  private readonly adapters: Map<string, AgentAdapter>;
  private readonly sessionStore: SessionStore;
  private readonly skillManager: SkillManager;
  private readonly mcpManager: McpManager;
  private readonly keyProtector: KeyProtector;
  private readonly send: HostRouterOptions['send'];
  private readonly spawnFn: typeof spawnSafeProcess;
  private readonly resolveExecFn: typeof resolveAgentExecutable;
  private readonly activeRuns = new Map<string, RunningProcess>();
  private readonly activeSessions = new Set<string>();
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
    const list = options.adapters ?? [
      ...createBuiltinAdapters(),
      ...createCustomAdapters(this.config.customAgents),
    ];
    this.adapters = new Map(list.map((a) => [a.id, a]));
    this.send = options.send;
    this.spawnFn = options.spawnFn ?? spawnSafeProcess;
    this.resolveExecFn = options.resolveExecFn ?? resolveAgentExecutable;
  }

  get activeRunCount(): number {
    return this.activeRuns.size;
  }

  cancelAll(): void {
    for (const run of this.activeRuns.values()) {
      run.cancel();
    }
    this.activeRuns.clear();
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

    const { id, type, payload } = raw;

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
        const detected: AgentInfo[] = [];
        for (const adapter of this.adapters.values()) {
          const info = await adapter.detect();
          if (info) detected.push(info);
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
        if (!req?.runId) {
          this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'Missing runId')));
          return;
        }
        const run = this.activeRuns.get(req.runId);
        if (run) {
          run.cancel();
          this.send(id, makeResponse(id, { cancelled: true, runId: req.runId }));
        } else {
          this.send(id, makeResponse(id, { cancelled: false, runId: req.runId }));
        }
        return;
      }

      case 'chat.stream':
        await this.handleChatStream(id, payload as Partial<ChatRequest> | undefined);
        return;

      case 'skills.list':
        await this.runSerialized(() => {
          this.send(id, makeResponse(id, { skills: this.skillManager.list() }));
        });
        return;

      case 'skills.sync':
        await this.runSerialized(async () => {
          try {
            const result = await this.skillManager.sync(payload as SkillSyncRequest);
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

      case 'skills.remove':
        await this.runSerialized(() => {
          try {
            const result = this.skillManager.remove(payload as SkillRemoveRequest);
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
          this.send(id, makeResponse(id, { servers: this.mcpManager.list() }));
        });
        return;

      case 'mcp.register':
        await this.runSerialized(() => {
          try {
            const result = this.mcpManager.register(payload as McpRegisterRequest);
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

      case 'mcp.remove':
        await this.runSerialized(() => {
          try {
            const result = this.mcpManager.remove(payload as McpRemoveRequest);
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

  private async handleChatStream(id: string, req: Partial<ChatRequest> | undefined): Promise<void> {
    if (!req?.agentId || typeof req.prompt !== 'string' || !req.prompt.trim()) {
      this.send(id, makeErrorResponse(id, makeError('INVALID_REQUEST', 'agentId and non-empty prompt are required')));
      return;
    }

    if (Buffer.byteLength(req.prompt, 'utf8') > MAX_PROMPT_BYTES) {
      this.send(id, makeErrorResponse(id, makeError('SIZE_LIMIT', `Prompt exceeds ${MAX_PROMPT_BYTES} bytes`)));
      return;
    }

    if (this.activeRuns.size >= this.config.maxConcurrentRuns) {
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

    let cwd: string;
    try {
      cwd = resolveAllowedWorkspace(req.cwd, this.config.allowedWorkspaces);
    } catch (err) {
      this.send(
        id,
        makeErrorResponse(id, makeError('PATH_REJECTED', err instanceof Error ? err.message : 'Invalid workspace')),
      );
      return;
    }

    const resolved = this.resolveExecFn(adapter.id);
    if (!resolved) {
      this.send(id, makeErrorResponse(id, makeError('NOT_INSTALLED', `Agent '${adapter.id}' is not installed`)));
      return;
    }

    const sessionId = req.sessionId || `s_${crypto.randomBytes(6).toString('hex')}`;
    if (this.activeSessions.has(sessionId)) {
      this.send(
        id,
        makeErrorResponse(
          id,
          makeError('CONCURRENCY_LIMIT', `Session '${sessionId}' already has an active run`, true),
        ),
      );
      return;
    }
    const existing = this.sessionStore.get(sessionId);
    const runId = `r_${crypto.randomBytes(6).toString('hex')}`;
    const permissionMode: PermissionMode =
      req.permissionMode === 'workspace-write' || req.permissionMode === 'default'
        ? req.permissionMode
        : 'read-only';

    const promptWithContext = req.context
      ? `[Context: ${JSON.stringify(req.context)}]\n\n${req.prompt}`
      : req.prompt;

    const cmd = adapter.buildCommand(resolved, {
      runId,
      sessionId,
      agentSessionId: existing?.agentSessionId,
      prompt: promptWithContext,
      cwd,
      model: req.model,
      permissionMode,
      allowUnsafeModes: this.config.allowUnsafeModes,
      claude: req.claude,
      codex: req.codex,
      copilot: req.copilot,
      opencode: req.opencode,
      gemini: req.gemini,
      agy: req.agy,
      cursor: req.cursor,
      kiro: req.kiro,
      grok: req.grok,
    });

    const emit = (event: AgentStreamEvent) => {
      if (event.type === 'session') {
        this.sessionStore.upsert({
          sessionId,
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
    const startMs = Date.now();

    this.sessionStore.upsert({
      sessionId,
      agentId: adapter.id,
      agentSessionId: existing?.agentSessionId,
      cwd,
      skillIds: req.skillIds,
      mcpNames: req.mcpNames,
    });
    emit({ type: 'run_started', runId, agentId: adapter.id, sessionId });

    const proc = this.spawnFn({
      executable: cmd.executable,
      args: cmd.args,
      cwd,
      stdinText: cmd.stdinText,
      timeoutMs: this.config.runTimeoutMs,
      onStdoutLine: (line) => parser.pushStdoutLine(line),
      onStderrLine: (line) => parser.pushStderrLine(line),
    });

    this.activeRuns.set(runId, proc);
    this.activeSessions.add(sessionId);
    const outcome = await proc.done;
    this.activeRuns.delete(runId);
    this.activeSessions.delete(sessionId);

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
