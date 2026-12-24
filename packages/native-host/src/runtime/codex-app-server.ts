import type { AgentStreamEvent, PermissionMode } from '@web-agent-link/protocol';
import { JsonRpcError, JsonRpcStdioClient } from './jsonrpc-stdio.js';
import { PermissionBroker } from './permissions.js';
import type { ResolvedExecutable } from './resolve-bin.js';
import type { WorkerTransport, WorkerTurnOutcome, WorkerTurnRequest } from './worker-pool.js';

export const CODEX_INTERRUPT_GRACE_MS = 2_000;
export const DEFAULT_MAX_THREADS_PER_CODEX_SERVER = 4;
const NO_ORIGIN_KEY = '__no_origin__';

export function supportsCodexAppServer(helpText: string | null): boolean {
  if (!helpText) return false;
  return /\bapp-server\b/.test(helpText);
}

function extractThreadId(res: Record<string, unknown> | undefined): string | undefined {
  const threadObj =
    typeof res?.thread === 'object' && res.thread !== null
      ? (res.thread as Record<string, unknown>)
      : undefined;
  if (typeof threadObj?.id === 'string') return threadObj.id;
  if (typeof res?.threadId === 'string') return res.threadId;
  return undefined;
}

function extractTurnId(res: Record<string, unknown> | undefined): string | undefined {
  const turnObj =
    typeof res?.turn === 'object' && res.turn !== null
      ? (res.turn as Record<string, unknown>)
      : undefined;
  if (typeof turnObj?.id === 'string') return turnObj.id;
  if (typeof res?.turnId === 'string') return res.turnId;
  return undefined;
}

function emitCodexNotification(
  method: string,
  p: Record<string, unknown>,
  turn: ActiveCodexTurn,
  onComplete: (outcome: Omit<WorkerTurnOutcome, 'agentSessionId'>) => void,
): void {
  const emit = turn.onEvent;

  if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
    turn.sawMessageDelta = true;
    emit({ type: 'delta', text: p.delta });
    return;
  }

  if (
    (method === 'item/reasoning/textDelta' || method === 'item/reasoning/summaryTextDelta') &&
    typeof p.delta === 'string'
  ) {
    turn.sawReasoningDelta = true;
    emit({ type: 'thinking', text: p.delta });
    return;
  }

  if (method === 'item/started' && typeof p.item === 'object' && p.item !== null) {
    const item = p.item as Record<string, unknown>;
    const t = String(item.type ?? '');
    const toolUseId = typeof item.id === 'string' ? item.id : undefined;
    if (t === 'commandExecution' || t === 'command_execution') {
      emit({
        type: 'tool_use',
        name: 'shell',
        ...(toolUseId ? { toolUseId } : {}),
        ...(typeof item.command === 'string' ? { summary: item.command } : {}),
      });
    } else if (t === 'mcpToolCall' || t === 'mcp_tool_call') {
      const name = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : 'mcp_tool';
      emit({
        type: 'tool_use',
        name,
        ...(toolUseId ? { toolUseId } : {}),
        ...(item.arguments !== undefined ? { input: item.arguments } : {}),
      });
    } else if (t === 'fileChange' || t === 'file_change') {
      emit({ type: 'tool_use', name: 'file_change', ...(toolUseId ? { toolUseId } : {}) });
    }
    return;
  }

  if (method === 'item/completed' && typeof p.item === 'object' && p.item !== null) {
    const item = p.item as Record<string, unknown>;
    const t = String(item.type ?? '');
    const toolUseId = typeof item.id === 'string' ? item.id : undefined;
    if ((t === 'agentMessage' || t === 'agent_message') && typeof item.text === 'string') {
      if (!turn.sawMessageDelta) {
        emit({ type: 'delta', text: item.text });
      }
    } else if (t === 'reasoning' && typeof item.text === 'string') {
      if (!turn.sawReasoningDelta) {
        emit({ type: 'thinking', text: item.text });
      }
    } else if (t === 'commandExecution' || t === 'command_execution') {
      const exitCode = typeof item.exitCode === 'number' ? item.exitCode : item.exit_code;
      const rawOut = item.aggregatedOutput ?? item.aggregated_output;
      emit({
        type: 'tool_result',
        name: 'shell',
        ...(toolUseId ? { toolUseId } : {}),
        ok: exitCode === 0,
        ...(typeof item.command === 'string' ? { summary: item.command } : {}),
        ...(typeof rawOut === 'string' ? { output: rawOut.slice(0, 1000) } : {}),
      });
    } else if (t === 'mcpToolCall' || t === 'mcp_tool_call') {
      const name = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : 'mcp_tool';
      emit({
        type: 'tool_result',
        name,
        ...(toolUseId ? { toolUseId } : {}),
        ok: item.status !== 'failed' && !item.error,
        ...(typeof item.result === 'string' ? { output: item.result.slice(0, 1000) } : {}),
      });
    } else if (t === 'fileChange' || t === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const summary = changes
        .map((c) => (c && typeof c === 'object' && 'path' in c ? String(c.path) : ''))
        .filter(Boolean)
        .join(', ');
      emit({
        type: 'tool_result',
        name: 'file_change',
        ...(toolUseId ? { toolUseId } : {}),
        ok: item.status !== 'failed',
        ...(summary ? { summary } : {}),
      });
    }
    return;
  }

  if (method === 'turn/completed') {
    const turnObj =
      typeof p.turn === 'object' && p.turn !== null
        ? (p.turn as Record<string, unknown>)
        : p;
    const status = typeof turnObj.status === 'string' ? turnObj.status : 'completed';
    const isError = status === 'failed';
    const usageObj =
      typeof p.usage === 'object' && p.usage !== null
        ? (p.usage as Record<string, unknown>)
        : typeof turnObj.usage === 'object' && turnObj.usage !== null
          ? (turnObj.usage as Record<string, unknown>)
          : undefined;
    emit({
      type: 'result_meta',
      isError,
      stopReason: status,
      ...(usageObj
        ? {
            usage: {
              ...(typeof usageObj.inputTokens === 'number'
                ? { inputTokens: usageObj.inputTokens }
                : typeof usageObj.input_tokens === 'number'
                  ? { inputTokens: usageObj.input_tokens }
                  : {}),
              ...(typeof usageObj.outputTokens === 'number'
                ? { outputTokens: usageObj.outputTokens }
                : typeof usageObj.output_tokens === 'number'
                  ? { outputTokens: usageObj.output_tokens }
                  : {}),
            },
          }
        : {}),
    });
    onComplete({
      exitCode: isError ? 1 : 0,
      timedOut: turn.timedOut,
      cancelled: turn.cancelled || status === 'interrupted',
    });
  }
}

async function decideCodexApproval(
  method: string,
  params: unknown,
  permissionBroker: PermissionBroker,
  permissionMode: PermissionMode,
  allowUnsafeModes: boolean,
  onEvent?: (event: AgentStreamEvent) => void,
): Promise<{ decision: 'approved' | 'denied' }> {
  const isCmd = method === 'execCommandApproval' || method === 'item/commandExecution/requestApproval';
  const isPatch = method === 'applyPatchApproval' || method === 'item/fileChange/requestApproval';
  if (!isCmd && !isPatch) {
    throw new JsonRpcError(-32601, `Unsupported Codex client request: ${method}`);
  }

  const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
  const requestId =
    typeof p.callId === 'string'
      ? p.callId
      : typeof p.itemId === 'string'
        ? p.itemId
        : `codex_perm_${Date.now()}`;
  const tool = isCmd ? 'shell' : 'apply_patch';
  const summary =
    typeof p.command === 'string'
      ? p.command
      : Array.isArray(p.command)
        ? p.command.join(' ')
        : typeof p.reason === 'string'
          ? p.reason
          : '';

  const decision = await permissionBroker.decide(
    {
      requestId,
      tool,
      summary,
      input: p,
      permissionMode,
      allowUnsafeModes,
    },
    onEvent,
  );

  return { decision: decision.allow ? 'approved' : 'denied' };
}

export interface CodexAppServerOptions {
  cwd: string;
  model?: string;
  permissionMode?: PermissionMode;
  sandboxMode?: 'read-only' | 'workspace-write' | 'danger-full-access';
  allowUnsafeModes?: boolean;
  agentSessionId?: string;
  permissionBroker?: PermissionBroker;
  interruptGraceMs?: number;
  clientVersion?: string;
}

function resolveCodexSandbox(options: CodexAppServerOptions): string {
  const base = options.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
  if (options.sandboxMode) {
    if (options.sandboxMode === 'danger-full-access' && !options.allowUnsafeModes) {
      return base;
    }
    return options.sandboxMode;
  }
  return base;
}

interface ActiveCodexTurn {
  runId: string;
  sessionId: string;
  turnId?: string;
  permissionMode: PermissionMode;
  onEvent: (event: AgentStreamEvent) => void;
  sawMessageDelta: boolean;
  sawReasoningDelta: boolean;
  cancelled: boolean;
  timedOut: boolean;
  settled: boolean;
  turnTimer: ReturnType<typeof setTimeout> | null;
  interruptTimer: ReturnType<typeof setTimeout> | null;
  resolve: (outcome: WorkerTurnOutcome) => void;
}

/**
 * Per-session persistent `codex app-server` worker transport over headerless NDJSON JSON-RPC.
 * Unlocks live `item/agentMessage/delta` + `item/reasoning/textDelta` streaming,
 * non-destructive `turn/interrupt`, `turn/steer`, and approval routing via `PermissionBroker`.
 */
export class CodexAppServerTransport implements WorkerTransport {
  readonly kind = 'app-server' as const;
  private readonly cwd: string;
  private readonly model?: string;
  private readonly sandbox: string;
  private readonly allowUnsafeModes: boolean;
  private readonly permissionBroker: PermissionBroker;
  private readonly interruptGraceMs: number;
  private readonly clientVersion: string;
  private _threadId?: string;
  private currentPermissionMode: PermissionMode;
  private activeTurn: ActiveCodexTurn | null = null;
  private closed = false;
  private readonly unsubNotif: () => void;
  private readonly unsubReq: () => void;

  constructor(
    readonly client: JsonRpcStdioClient,
    options: CodexAppServerOptions,
  ) {
    this.cwd = options.cwd;
    this.model = options.model;
    this.currentPermissionMode = options.permissionMode ?? 'read-only';
    this.allowUnsafeModes = Boolean(options.allowUnsafeModes);
    this.sandbox = resolveCodexSandbox(options);
    this._threadId = options.agentSessionId;
    this.permissionBroker = options.permissionBroker ?? new PermissionBroker();
    this.interruptGraceMs = Math.max(50, options.interruptGraceMs ?? CODEX_INTERRUPT_GRACE_MS);
    this.clientVersion = options.clientVersion ?? '0.2.1';

    this.unsubNotif = client.onNotification((method, params) => this.handleNotification(method, params));
    this.unsubReq = client.onRequest((method, params) => this.handleServerRequest(method, params));

    void client.proc.exited.then(({ exitCode, signal }) => {
      if (this.activeTurn && !this.activeTurn.settled) {
        this.settleTurn({
          exitCode,
          timedOut: this.activeTurn.timedOut,
          cancelled: this.activeTurn.cancelled,
          crashed: !this.closed,
          errorMessage: `Codex app-server exited (code=${exitCode}${signal ? `, signal=${signal}` : ''})`,
          ...(this._threadId ? { agentSessionId: this._threadId } : {}),
        });
      }
    });
  }

  static async spawnAndInitialize(
    resolved: ResolvedExecutable,
    options: CodexAppServerOptions,
  ): Promise<CodexAppServerTransport> {
    const client = JsonRpcStdioClient.spawn(
      {
        executable: resolved.executable,
        args: [...resolved.baseArgs, 'app-server'],
        cwd: options.cwd,
      },
      { omitJsonRpcHeader: true },
    );
    const transport = new CodexAppServerTransport(client, options);
    try {
      await transport.initialize();
      return transport;
    } catch (err) {
      await transport.close();
      throw err;
    }
  }

  get pid(): number | undefined {
    return this.client.pid;
  }

  get agentSessionId(): string | undefined {
    return this._threadId;
  }

  get isAlive(): boolean {
    return !this.closed && this.client.isAlive;
  }

  async initialize(): Promise<void> {
    await this.client.callWithBusyBackoff('initialize', {
      clientInfo: { name: 'agentlink', version: this.clientVersion },
      capabilities: { experimentalApi: false },
    });
    await this.client.notify('initialized');

    const threadMethod = this._threadId ? 'thread/resume' : 'thread/start';
    const threadParams: Record<string, unknown> = {
      cwd: this.cwd,
      sandbox: this.sandbox,
      ...(this.model ? { model: this.model } : {}),
      ...(this._threadId ? { threadId: this._threadId } : {}),
    };
    const res = await this.client.callWithBusyBackoff<Record<string, unknown>>(
      threadMethod,
      threadParams,
    );
    const threadId = extractThreadId(res);
    if (!threadId) {
      throw new Error(`Codex ${threadMethod} did not return a thread id`);
    }
    this._threadId = threadId;
  }

  private settleTurn(outcome: WorkerTurnOutcome): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    this.activeTurn = null;
    if (turn.turnTimer) clearTimeout(turn.turnTimer);
    if (turn.interruptTimer) clearTimeout(turn.interruptTimer);
    turn.resolve(outcome);
  }

  private handleNotification(method: string, params: unknown): void {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};

    // Scope events to the active thread/turn when tagged.
    if (typeof p.threadId === 'string' && this._threadId && p.threadId !== this._threadId) {
      return;
    }
    if (typeof p.turnId === 'string' && turn.turnId && p.turnId !== turn.turnId) {
      return;
    }

    emitCodexNotification(method, p, turn, (partial) => {
      this.settleTurn({
        ...partial,
        ...(this._threadId ? { agentSessionId: this._threadId } : {}),
      });
    });
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    return decideCodexApproval(
      method,
      params,
      this.permissionBroker,
      this.activeTurn?.permissionMode ?? this.currentPermissionMode,
      this.allowUnsafeModes,
      this.activeTurn?.onEvent,
    );
  }

  async executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    if (!this.isAlive || !this._threadId) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: 'Codex app-server worker is not initialized or alive',
        ...(this._threadId ? { agentSessionId: this._threadId } : {}),
      };
    }

    if (this.activeTurn) {
      throw new Error('CodexAppServerTransport already has an active turn');
    }

    this.currentPermissionMode = req.permissionMode;
    req.onEvent({ type: 'session', sessionId: req.sessionId, agentSessionId: this._threadId });

    return new Promise<WorkerTurnOutcome>((resolve) => {
      const turn: ActiveCodexTurn = {
        runId: req.runId,
        sessionId: req.sessionId,
        permissionMode: req.permissionMode,
        onEvent: req.onEvent,
        sawMessageDelta: false,
        sawReasoningDelta: false,
        cancelled: false,
        timedOut: false,
        settled: false,
        turnTimer: null,
        interruptTimer: null,
        resolve,
      };
      this.activeTurn = turn;

      if (req.timeoutMs > 0) {
        turn.turnTimer = setTimeout(() => {
          if (turn.settled) return;
          turn.timedOut = true;
          void this.cancelTurn(req.runId);
        }, req.timeoutMs);
        (turn.turnTimer as { unref?: () => void }).unref?.();
      }

      this.client
        .callWithBusyBackoff<Record<string, unknown>>('turn/start', {
          threadId: this._threadId,
          input: [{ type: 'text', text: req.prompt }],
          ...(req.model ? { model: req.model } : {}),
        })
        .then((res) => {
          const turnObj =
            typeof res?.turn === 'object' && res.turn !== null
              ? (res.turn as Record<string, unknown>)
              : undefined;
          const turnId =
            typeof turnObj?.id === 'string'
              ? turnObj.id
              : typeof res?.turnId === 'string'
                ? res.turnId
                : undefined;
          if (turnId && !turn.settled) {
            turn.turnId = turnId;
          }
        })
        .catch((err) => {
          if (turn.settled) return;
          this.settleTurn({
            exitCode: 1,
            timedOut: turn.timedOut,
            cancelled: turn.cancelled,
            crashed: !this.client.isAlive,
            errorMessage: err instanceof Error ? err.message : String(err),
            ...(this._threadId ? { agentSessionId: this._threadId } : {}),
          });
        });
    });
  }

  async cancelTurn(runId: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn || turn.settled || turn.runId !== runId || !this._threadId) {
      return false;
    }
    turn.cancelled = true;
    if (!turn.interruptTimer) {
      turn.interruptTimer = setTimeout(() => {
        if (!turn.settled) {
          this.client.proc.kill();
        }
      }, this.interruptGraceMs);
      (turn.interruptTimer as { unref?: () => void }).unref?.();
    }

    try {
      await this.client.call('turn/interrupt', {
        threadId: this._threadId,
        ...(turn.turnId ? { turnId: turn.turnId } : {}),
      });
      return true;
    } catch {
      this.client.proc.kill();
      return false;
    }
  }

  async steer(prompt: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!this.isAlive || !turn || turn.settled || !this._threadId || !turn.turnId) {
      return false;
    }
    try {
      await this.client.call('turn/steer', {
        threadId: this._threadId,
        expectedTurnId: turn.turnId,
        input: [{ type: 'text', text: prompt }],
      });
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubNotif();
    this.unsubReq();
    await this.client.close();
  }
}

export interface SharedCodexServerOptions {
  allowUnsafeModes?: boolean;
  permissionBroker?: PermissionBroker;
  interruptGraceMs?: number;
  maxConcurrentTurns?: number;
  clientVersion?: string;
}

/**
 * Shared multi-thread `codex app-server` multiplexer scoped to a single `originKey`.
 * Demultiplexes notifications and approval requests by `(threadId, turnId)` across
 * concurrent threads while keeping different `originKey`s strictly process-isolated.
 */
export class SharedCodexAppServer {
  private readonly maxConcurrentTurns: number;
  private readonly allowUnsafeModes: boolean;
  private readonly permissionBroker: PermissionBroker;
  private readonly interruptGraceMs: number;
  private readonly clientVersion: string;
  private readonly activeTurns = new Map<string, ActiveCodexTurn>();
  private readonly runIdToThreadId = new Map<string, string>();
  private readonly threadRefs = new Set<string>();
  private readonly threadPermissionModes = new Map<string, PermissionMode>();
  private closed = false;
  private readonly unsubNotif: () => void;
  private readonly unsubReq: () => void;
  private readonly onDead?: () => void;

  constructor(
    readonly client: JsonRpcStdioClient,
    options: SharedCodexServerOptions = {},
    onDead?: () => void,
  ) {
    this.allowUnsafeModes = Boolean(options.allowUnsafeModes);
    this.permissionBroker = options.permissionBroker ?? new PermissionBroker();
    this.interruptGraceMs = Math.max(50, options.interruptGraceMs ?? CODEX_INTERRUPT_GRACE_MS);
    this.maxConcurrentTurns = Math.max(1, options.maxConcurrentTurns ?? DEFAULT_MAX_THREADS_PER_CODEX_SERVER);
    this.clientVersion = options.clientVersion ?? '0.2.1';
    this.onDead = onDead;

    this.unsubNotif = client.onNotification((method, params) => this.handleNotification(method, params));
    this.unsubReq = client.onRequest((method, params) => this.handleServerRequest(method, params));

    void client.proc.exited.then(({ exitCode, signal }) => {
      const msg = `Shared Codex app-server exited (code=${exitCode}${signal ? `, signal=${signal}` : ''})`;
      for (const threadId of Array.from(this.activeTurns.keys())) {
        const turn = this.activeTurns.get(threadId);
        if (!turn || turn.settled) continue;
        this.settleTurn(threadId, {
          exitCode,
          timedOut: turn.timedOut,
          cancelled: turn.cancelled,
          crashed: !this.closed,
          errorMessage: msg,
          agentSessionId: threadId,
        });
      }
      this.onDead?.();
    });
  }

  static async spawnAndInitialize(
    resolved: ResolvedExecutable,
    cwd: string,
    options: SharedCodexServerOptions = {},
    onDead?: () => void,
  ): Promise<SharedCodexAppServer> {
    const client = JsonRpcStdioClient.spawn(
      {
        executable: resolved.executable,
        args: [...resolved.baseArgs, 'app-server'],
        cwd,
      },
      { omitJsonRpcHeader: true },
    );
    const server = new SharedCodexAppServer(client, options, onDead);
    try {
      await server.initialize();
      return server;
    } catch (err) {
      await server.close();
      throw err;
    }
  }

  get pid(): number | undefined {
    return this.client.pid;
  }

  get isAlive(): boolean {
    return !this.closed && this.client.isAlive;
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  get refCount(): number {
    return this.threadRefs.size;
  }

  canAcceptTurn(): boolean {
    return this.isAlive && this.activeTurns.size < this.maxConcurrentTurns;
  }

  async initialize(): Promise<void> {
    await this.client.callWithBusyBackoff('initialize', {
      clientInfo: { name: 'agentlink', version: this.clientVersion },
      capabilities: { experimentalApi: false },
    });
    await this.client.notify('initialized');
  }

  async openThread(options: CodexAppServerOptions): Promise<SharedCodexThreadTransport> {
    const sandbox = resolveCodexSandbox(options);
    const threadMethod = options.agentSessionId ? 'thread/resume' : 'thread/start';
    const threadParams: Record<string, unknown> = {
      cwd: options.cwd,
      sandbox,
      ...(options.model ? { model: options.model } : {}),
      ...(options.agentSessionId ? { threadId: options.agentSessionId } : {}),
    };
    const res = await this.client.callWithBusyBackoff<Record<string, unknown>>(
      threadMethod,
      threadParams,
    );
    const threadId = extractThreadId(res);
    if (!threadId) {
      throw new Error(`Codex ${threadMethod} did not return a thread id`);
    }
    this.threadRefs.add(threadId);
    this.threadPermissionModes.set(threadId, options.permissionMode ?? 'read-only');
    return new SharedCodexThreadTransport(this, threadId);
  }

  private settleTurn(threadId: string, outcome: WorkerTurnOutcome): void {
    const turn = this.activeTurns.get(threadId);
    if (!turn || turn.settled) return;
    turn.settled = true;
    this.activeTurns.delete(threadId);
    this.runIdToThreadId.delete(turn.runId);
    if (turn.turnTimer) clearTimeout(turn.turnTimer);
    if (turn.interruptTimer) clearTimeout(turn.interruptTimer);
    turn.resolve(outcome);
  }

  private handleNotification(method: string, params: unknown): void {
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined;
    if (!threadId) return;
    const turn = this.activeTurns.get(threadId);
    if (!turn || turn.settled) return;
    if (typeof p.turnId === 'string' && turn.turnId && p.turnId !== turn.turnId) {
      return;
    }

    emitCodexNotification(method, p, turn, (partial) => {
      this.settleTurn(threadId, { ...partial, agentSessionId: threadId });
    });
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
    const threadId = typeof p.threadId === 'string' ? p.threadId : undefined;
    const turn = threadId ? this.activeTurns.get(threadId) : undefined;
    const permissionMode =
      turn?.permissionMode ??
      (threadId ? this.threadPermissionModes.get(threadId) : undefined) ??
      'read-only';
    return decideCodexApproval(
      method,
      params,
      this.permissionBroker,
      permissionMode,
      this.allowUnsafeModes,
      turn?.onEvent,
    );
  }

  async executeThreadTurn(threadId: string, req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    if (!this.isAlive) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: 'Shared Codex app-server is not alive',
        agentSessionId: threadId,
      };
    }
    if (this.activeTurns.has(threadId)) {
      throw new Error(`Codex thread '${threadId}' already has an active turn`);
    }

    this.threadPermissionModes.set(threadId, req.permissionMode);
    req.onEvent({ type: 'session', sessionId: req.sessionId, agentSessionId: threadId });

    return new Promise<WorkerTurnOutcome>((resolve) => {
      const turn: ActiveCodexTurn = {
        runId: req.runId,
        sessionId: req.sessionId,
        permissionMode: req.permissionMode,
        onEvent: req.onEvent,
        sawMessageDelta: false,
        sawReasoningDelta: false,
        cancelled: false,
        timedOut: false,
        settled: false,
        turnTimer: null,
        interruptTimer: null,
        resolve,
      };
      this.activeTurns.set(threadId, turn);
      this.runIdToThreadId.set(req.runId, threadId);

      if (req.timeoutMs > 0) {
        turn.turnTimer = setTimeout(() => {
          if (turn.settled) return;
          turn.timedOut = true;
          void this.cancelThreadTurn(threadId, req.runId);
        }, req.timeoutMs);
        (turn.turnTimer as { unref?: () => void }).unref?.();
      }

      this.client
        .callWithBusyBackoff<Record<string, unknown>>('turn/start', {
          threadId,
          input: [{ type: 'text', text: req.prompt }],
          ...(req.model ? { model: req.model } : {}),
        })
        .then((res) => {
          const turnId = extractTurnId(res);
          if (turnId && !turn.settled) {
            turn.turnId = turnId;
          }
        })
        .catch((err) => {
          if (turn.settled) return;
          this.settleTurn(threadId, {
            exitCode: 1,
            timedOut: turn.timedOut,
            cancelled: turn.cancelled,
            crashed: !this.client.isAlive,
            errorMessage: err instanceof Error ? err.message : String(err),
            agentSessionId: threadId,
          });
        });
    });
  }

  async cancelThreadTurn(threadId: string, runId: string): Promise<boolean> {
    const turn = this.activeTurns.get(threadId);
    if (!turn || turn.settled || turn.runId !== runId) {
      return false;
    }
    turn.cancelled = true;
    if (!turn.interruptTimer) {
      turn.interruptTimer = setTimeout(() => {
        if (!turn.settled) {
          this.settleTurn(threadId, {
            exitCode: 1,
            timedOut: turn.timedOut,
            cancelled: true,
            crashed: true,
            errorMessage: 'Codex turn/interrupt timed out',
            agentSessionId: threadId,
          });
        }
      }, this.interruptGraceMs);
      (turn.interruptTimer as { unref?: () => void }).unref?.();
    }

    try {
      await this.client.call('turn/interrupt', {
        threadId,
        ...(turn.turnId ? { turnId: turn.turnId } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  async steerThread(threadId: string, prompt: string): Promise<boolean> {
    const turn = this.activeTurns.get(threadId);
    if (!this.isAlive || !turn || turn.settled || !turn.turnId) {
      return false;
    }
    try {
      await this.client.call('turn/steer', {
        threadId,
        expectedTurnId: turn.turnId,
        input: [{ type: 'text', text: prompt }],
      });
      return true;
    } catch {
      return false;
    }
  }

  async releaseThread(threadId: string): Promise<void> {
    const active = this.activeTurns.get(threadId);
    if (active && !active.settled) {
      await this.cancelThreadTurn(threadId, active.runId);
    }
    this.threadRefs.delete(threadId);
    this.threadPermissionModes.delete(threadId);
    if (this.threadRefs.size === 0 && !this.closed) {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubNotif();
    this.unsubReq();
    await this.client.close();
  }
}

export class SharedCodexThreadTransport implements WorkerTransport {
  readonly kind = 'app-server' as const;
  private released = false;

  constructor(
    readonly server: SharedCodexAppServer,
    readonly agentSessionId: string,
  ) {}

  get pid(): number | undefined {
    return this.server.pid;
  }

  get isAlive(): boolean {
    return !this.released && this.server.isAlive;
  }

  async executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    if (this.released) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: 'Shared Codex thread handle was already closed',
        agentSessionId: this.agentSessionId,
      };
    }
    return this.server.executeThreadTurn(this.agentSessionId, req);
  }

  async cancelTurn(runId: string): Promise<boolean> {
    return this.server.cancelThreadTurn(this.agentSessionId, runId);
  }

  async steer(prompt: string): Promise<boolean> {
    return this.server.steerThread(this.agentSessionId, prompt);
  }

  async close(): Promise<void> {
    if (this.released) return;
    this.released = true;
    await this.server.releaseThread(this.agentSessionId);
  }
}

export interface CodexAppServerPoolOptions {
  maxThreadsPerServer?: number;
  spawnServerFn?: (
    resolved: ResolvedExecutable,
    cwd: string,
    options: SharedCodexServerOptions,
    onDead: () => void,
  ) => Promise<SharedCodexAppServer>;
}

interface SharedServerRecord {
  key: string;
  originScope: string;
  server: SharedCodexAppServer;
}

/**
 * Pool of shared `codex app-server` processes strictly partitioned by `originKey`.
 * Spills to a new server when an existing server hits `maxThreadsPerServer` active turns.
 */
export class CodexAppServerPool {
  readonly maxThreadsPerServer: number;
  private readonly spawnServer: NonNullable<CodexAppServerPoolOptions['spawnServerFn']>;
  private readonly serversByKey = new Map<string, SharedServerRecord[]>();
  private readonly inFlightSpawns = new Map<string, Promise<SharedServerRecord>>();

  constructor(options: CodexAppServerPoolOptions = {}) {
    this.maxThreadsPerServer = Math.max(1, options.maxThreadsPerServer ?? DEFAULT_MAX_THREADS_PER_CODEX_SERVER);
    this.spawnServer =
      options.spawnServerFn ??
      ((resolved, cwd, serverOpts, onDead) =>
        SharedCodexAppServer.spawnAndInitialize(resolved, cwd, serverOpts, onDead));
  }

  private scopeFor(originKey?: string): string {
    return originKey || NO_ORIGIN_KEY;
  }

  private poolKey(originKey: string | undefined, resolved: ResolvedExecutable, allowUnsafeModes: boolean): string {
    return `${this.scopeFor(originKey)}\0${resolved.executable}\0${resolved.baseArgs.join('\0')}\0${allowUnsafeModes ? '1' : '0'}`;
  }

  get serverCount(): number {
    let total = 0;
    for (const list of this.serversByKey.values()) {
      total += list.length;
    }
    return total;
  }

  async acquireThread(params: {
    originKey?: string;
    resolved: ResolvedExecutable;
    options: CodexAppServerOptions;
  }): Promise<SharedCodexThreadTransport> {
    const originScope = this.scopeFor(params.originKey);
    const key = this.poolKey(params.originKey, params.resolved, Boolean(params.options.allowUnsafeModes));
    let list = this.serversByKey.get(key);
    if (!list) {
      list = [];
      this.serversByKey.set(key, list);
    }

    // Prune dead records first.
    for (let i = list.length - 1; i >= 0; i--) {
      if (!list[i]!.server.isAlive) {
        list.splice(i, 1);
      }
    }

    let record = list.find((r) => r.server.canAcceptTurn());
    if (!record) {
      const pending = this.inFlightSpawns.get(key);
      if (pending) {
        const awaited = await pending.catch(() => undefined);
        if (awaited && awaited.server.isAlive && awaited.server.canAcceptTurn()) {
          record = awaited;
        }
      }
    }
    if (!record) {
      const serverOpts: SharedCodexServerOptions = {
        allowUnsafeModes: params.options.allowUnsafeModes,
        permissionBroker: params.options.permissionBroker,
        interruptGraceMs: params.options.interruptGraceMs,
        maxConcurrentTurns: this.maxThreadsPerServer,
        clientVersion: params.options.clientVersion,
      };
      const spawnPromise = (async (): Promise<SharedServerRecord> => {
        let createdRef: SharedServerRecord | undefined;
        const server = await this.spawnServer(params.resolved, params.options.cwd, serverOpts, () => {
          if (!createdRef) return;
          const arr = this.serversByKey.get(key);
          if (!arr) return;
          const idx = arr.indexOf(createdRef);
          if (idx >= 0) arr.splice(idx, 1);
          if (arr.length === 0) this.serversByKey.delete(key);
        });
        createdRef = { key, originScope, server };
        list.push(createdRef);
        return createdRef;
      })();
      this.inFlightSpawns.set(key, spawnPromise);
      try {
        record = await spawnPromise;
      } finally {
        if (this.inFlightSpawns.get(key) === spawnPromise) {
          this.inFlightSpawns.delete(key);
        }
      }
    }

    return record.server.openThread(params.options);
  }

  async evictByOrigin(originKey: string): Promise<number> {
    const targetScope = this.scopeFor(originKey);
    const toClose: SharedCodexAppServer[] = [];
    for (const [key, list] of Array.from(this.serversByKey.entries())) {
      const remaining: SharedServerRecord[] = [];
      for (const rec of list) {
        if (rec.originScope === targetScope) {
          toClose.push(rec.server);
        } else {
          remaining.push(rec);
        }
      }
      if (remaining.length === 0) {
        this.serversByKey.delete(key);
      } else {
        this.serversByKey.set(key, remaining);
      }
    }
    await Promise.allSettled(toClose.map((s) => s.close()));
    return toClose.length;
  }

  async closeAll(): Promise<void> {
    const all: SharedCodexAppServer[] = [];
    for (const list of this.serversByKey.values()) {
      for (const rec of list) {
        all.push(rec.server);
      }
    }
    this.serversByKey.clear();
    await Promise.allSettled(all.map((s) => s.close()));
  }
}
