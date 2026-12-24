import type { AgentStreamEvent, McpServerSpec, PermissionMode } from '@web-agent-link/protocol';
import { buildAcpMcpServersPayload, type AcpMcpCapabilities } from '../mcp.js';
import { JsonRpcError, JsonRpcStdioClient } from './jsonrpc-stdio.js';
import { PermissionBroker } from './permissions.js';
import type { ResolvedExecutable } from './resolve-bin.js';
import type { WorkerDynamicConfig, WorkerTransport, WorkerTurnOutcome, WorkerTurnRequest } from './worker-pool.js';

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_CANCEL_GRACE_MS = 2_000;

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  mcpCapabilities?: AcpMcpCapabilities;
  sessionCapabilities?: {
    resume?: unknown;
  };
}

export interface AcpWorkerOptions {
  cwd: string;
  model?: string;
  mcpSpecs?: McpServerSpec[];
  agentSessionId?: string;
  permissionMode?: PermissionMode;
  allowUnsafeModes?: boolean;
  permissionBroker?: PermissionBroker;
  cancelGraceMs?: number;
  clientVersion?: string;
}

/**
 * Returns ACP v1 launch arguments for Wave 1 (`copilot`, `gemini`, `opencode`) and
 * Wave 2 (`cursor`, `kiro`, `grok`) agents, or `null` if the agent has no ACP mode.
 */
export function getAcpLaunchArgs(agentId: string, helpText?: string | null): string[] | null {
  switch (agentId) {
    case 'copilot':
      return ['--acp', '--stdio'];
    case 'gemini':
      if (helpText && !helpText.includes('--acp') && helpText.includes('--experimental-acp')) {
        return ['--experimental-acp'];
      }
      return ['--acp'];
    case 'opencode':
      return ['acp'];
    case 'cursor':
      return ['acp'];
    case 'kiro':
      return ['acp'];
    case 'grok':
      return ['agent', 'stdio'];
    default:
      return null;
  }
}

export function supportsAcpFlag(agentId: string, helpText: string | null): boolean {
  if (!helpText) return false;
  switch (agentId) {
    case 'copilot':
      return helpText.includes('--acp');
    case 'gemini':
      return helpText.includes('--acp') || helpText.includes('--experimental-acp');
    case 'opencode':
    case 'cursor':
    case 'kiro':
      return /\bacp\b/.test(helpText);
    case 'grok':
      return /\bagent\b/.test(helpText);
    default:
      return false;
  }
}

function extractTextContent(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (typeof content === 'object' && content !== null) {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
  }
  return null;
}

function summarizeToolOutput(content: unknown): string | undefined {
  if (typeof content === 'string') return content.slice(0, 1000);
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (typeof item === 'object' && item !== null) {
          const inner = (item as Record<string, unknown>).content;
          return extractTextContent(inner) ?? extractTextContent(item) ?? '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    return texts ? texts.slice(0, 1000) : undefined;
  }
  return undefined;
}

interface ActiveAcpTurn {
  runId: string;
  sessionId: string;
  permissionMode: PermissionMode;
  onEvent: (event: AgentStreamEvent) => void;
  cancelled: boolean;
  cancelTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Persistent ACP v1 (`protocolVersion: 1`) worker transport over `JsonRpcStdioClient`.
 * Prefers `session/resume` over history-replaying `session/load`, muting `session/update`
 * during `session/load` so historical messages are never re-emitted as live deltas.
 */
export class AcpWorkerTransport implements WorkerTransport {
  readonly kind = 'acp' as const;
  private readonly cwd: string;
  private readonly mcpSpecs: McpServerSpec[];
  private readonly allowUnsafeModes: boolean;
  private readonly permissionBroker: PermissionBroker;
  private readonly cancelGraceMs: number;
  private readonly clientVersion: string;
  private readonly toolNamesById = new Map<string, string>();
  private agentCapabilities: AcpAgentCapabilities = {};
  private _agentSessionId?: string;
  private currentModel?: string;
  private currentPermissionMode: PermissionMode;
  private activeTurn: ActiveAcpTurn | null = null;
  private muteUpdates = false;
  private closed = false;
  private readonly unsubNotif: () => void;
  private readonly unsubReq: () => void;

  constructor(
    readonly client: JsonRpcStdioClient,
    options: AcpWorkerOptions,
  ) {
    this.cwd = options.cwd;
    this.mcpSpecs = options.mcpSpecs ?? [];
    this._agentSessionId = options.agentSessionId;
    this.currentModel = options.model;
    this.currentPermissionMode = options.permissionMode ?? 'read-only';
    this.allowUnsafeModes = Boolean(options.allowUnsafeModes);
    this.permissionBroker = options.permissionBroker ?? new PermissionBroker();
    this.cancelGraceMs = Math.max(50, options.cancelGraceMs ?? ACP_CANCEL_GRACE_MS);
    this.clientVersion = options.clientVersion ?? '0.2.0';

    this.unsubNotif = client.onNotification((method, params) => this.handleNotification(method, params));
    this.unsubReq = client.onRequest((method, params) => this.handleServerRequest(method, params));
  }

  static async spawnAndInitialize(
    resolved: ResolvedExecutable,
    acpArgs: string[],
    options: AcpWorkerOptions,
  ): Promise<AcpWorkerTransport> {
    const client = JsonRpcStdioClient.spawn({
      executable: resolved.executable,
      args: [...resolved.baseArgs, ...acpArgs],
      cwd: options.cwd,
    });
    const transport = new AcpWorkerTransport(client, options);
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
    return this._agentSessionId;
  }

  get isAlive(): boolean {
    return !this.closed && this.client.isAlive;
  }

  get capabilities(): AcpAgentCapabilities {
    return this.agentCapabilities;
  }

  private async applyInitialModel(res: Record<string, unknown> | undefined): Promise<void> {
    if (!this._agentSessionId) return;
    let targetModel = this.currentModel;
    if (!targetModel && res && typeof res.models === 'object' && res.models !== null) {
      const modelsObj = res.models as Record<string, unknown>;
      if (
        typeof modelsObj.currentModelId === 'string' &&
        modelsObj.currentModelId.trim().length > 0 &&
        Array.isArray(modelsObj.availableModels) &&
        modelsObj.availableModels.length > 0
      ) {
        // Explicit `session/set_model` avoids Copilot CLI 1.0.x falling back to a retired default model.
        targetModel = modelsObj.currentModelId;
      }
    }
    if (!targetModel) return;
    try {
      await this.client.call('session/set_model', {
        sessionId: this._agentSessionId,
        modelId: targetModel,
      });
      this.currentModel = targetModel;
    } catch {
      // Best-effort: older ACP servers may not implement `session/set_model`.
    }
  }

  async initialize(): Promise<void> {
    const initResp = (await this.client.call<Record<string, unknown>>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: 'agentlink', version: this.clientVersion },
      clientCapabilities: {},
    })) ?? {};

    const rawCaps =
      typeof initResp.agentCapabilities === 'object' && initResp.agentCapabilities !== null
        ? (initResp.agentCapabilities as AcpAgentCapabilities)
        : {};
    this.agentCapabilities = rawCaps;

    const mcpServers = buildAcpMcpServersPayload(this.mcpSpecs, rawCaps.mcpCapabilities);

    if (this._agentSessionId && rawCaps.sessionCapabilities?.resume) {
      const res = await this.client.call<Record<string, unknown>>('session/resume', {
        sessionId: this._agentSessionId,
        cwd: this.cwd,
        mcpServers,
      });
      if (typeof res?.sessionId === 'string') {
        this._agentSessionId = res.sessionId;
      }
      await this.applyInitialModel(res);
      return;
    }

    if (this._agentSessionId && rawCaps.loadSession === true) {
      this.muteUpdates = true;
      let res: Record<string, unknown> | undefined;
      try {
        res = await this.client.call<Record<string, unknown>>('session/load', {
          sessionId: this._agentSessionId,
          cwd: this.cwd,
          mcpServers,
        });
        if (typeof res?.sessionId === 'string') {
          this._agentSessionId = res.sessionId;
        }
      } finally {
        this.muteUpdates = false;
      }
      await this.applyInitialModel(res);
      return;
    }

    const res = await this.client.call<Record<string, unknown>>('session/new', {
      cwd: this.cwd,
      mcpServers,
    });
    if (typeof res?.sessionId === 'string') {
      this._agentSessionId = res.sessionId;
    } else {
      throw new Error('ACP session/new response did not include sessionId');
    }
    await this.applyInitialModel(res);
  }

  async updateConfig(update: WorkerDynamicConfig): Promise<boolean> {
    if (!this.isAlive || !this._agentSessionId) return false;
    if (update.model && update.model !== this.currentModel) {
      try {
        await this.client.call('session/set_model', {
          sessionId: this._agentSessionId,
          modelId: update.model,
        });
        this.currentModel = update.model;
      } catch {
        return false;
      }
    }
    if (update.permissionMode) {
      this.currentPermissionMode = update.permissionMode;
    }
    return true;
  }

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || this.muteUpdates || !this.activeTurn) {
      return;
    }
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : null;
    if (!p) return;
    const update =
      typeof p.update === 'object' && p.update !== null
        ? (p.update as Record<string, unknown>)
        : p;

    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    const emit = this.activeTurn.onEvent;

    if (kind === 'agent_message_chunk') {
      const text = extractTextContent(update.content);
      if (text !== null) emit({ type: 'delta', text });
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractTextContent(update.content);
      if (text !== null) emit({ type: 'thinking', text });
      return;
    }

    if (kind === 'tool_call') {
      const toolUseId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      const name =
        typeof update.title === 'string'
          ? update.title
          : typeof update.name === 'string'
            ? update.name
            : 'tool';
      if (toolUseId) this.toolNamesById.set(toolUseId, name);
      emit({
        type: 'tool_use',
        name,
        ...(toolUseId ? { toolUseId } : {}),
        ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const toolUseId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      const name =
        (toolUseId && this.toolNamesById.get(toolUseId)) ||
        (typeof update.title === 'string' ? update.title : 'tool');
      const status = typeof update.status === 'string' ? update.status : '';
      if (status === 'completed' || status === 'failed') {
        const output = summarizeToolOutput(update.content ?? update.rawOutput);
        emit({
          type: 'tool_result',
          name,
          ...(toolUseId ? { toolUseId } : {}),
          ok: status === 'completed',
          ...(output !== undefined ? { output } : {}),
        });
      }
    }
  }

  private async handleServerRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== 'session/request_permission') {
      throw new JsonRpcError(-32601, `Unsupported ACP client method: ${method}`);
    }
    const p = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
    const toolCall =
      typeof p.toolCall === 'object' && p.toolCall !== null
        ? (p.toolCall as Record<string, unknown>)
        : {};
    const options = Array.isArray(p.options)
      ? (p.options as Array<Record<string, unknown>>)
      : [];

    const requestId =
      typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : `perm_${Date.now()}`;
    const tool =
      typeof toolCall.title === 'string'
        ? toolCall.title
        : typeof toolCall.name === 'string'
          ? toolCall.name
          : 'tool';
    const summary =
      toolCall.rawInput !== undefined ? JSON.stringify(toolCall.rawInput).slice(0, 200) : '';

    const decision = await this.permissionBroker.decide(
      {
        requestId,
        tool,
        summary,
        input: toolCall.rawInput,
        permissionMode: this.activeTurn?.permissionMode ?? this.currentPermissionMode,
        allowUnsafeModes: this.allowUnsafeModes,
      },
      this.activeTurn?.onEvent,
    );

    if (decision.allow) {
      const allowOpt = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? options[0];
      if (allowOpt && typeof allowOpt.optionId === 'string') {
        return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
      }
      return { outcome: { outcome: 'cancelled' } };
    }

    const denyOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
    if (denyOpt && typeof denyOpt.optionId === 'string') {
      return { outcome: { outcome: 'selected', optionId: denyOpt.optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  async executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    if (!this.isAlive || !this._agentSessionId) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: 'ACP worker is not initialized or alive',
        ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
      };
    }

    if (this.activeTurn) {
      throw new Error('AcpWorkerTransport already has an active turn');
    }

    this.currentPermissionMode = req.permissionMode;
    const turn: ActiveAcpTurn = {
      runId: req.runId,
      sessionId: req.sessionId,
      permissionMode: req.permissionMode,
      onEvent: req.onEvent,
      cancelled: false,
      cancelTimer: null,
    };
    this.activeTurn = turn;

    req.onEvent({ type: 'session', sessionId: req.sessionId, agentSessionId: this._agentSessionId });

    try {
      const res = await this.client.call<Record<string, unknown>>(
        'session/prompt',
        {
          sessionId: this._agentSessionId,
          prompt: [{ type: 'text', text: req.prompt }],
        },
        { timeoutMs: req.timeoutMs },
      );
      const stopReason = typeof res?.stopReason === 'string' ? res.stopReason : undefined;
      req.onEvent({
        type: 'result_meta',
        isError: false,
        ...(stopReason ? { stopReason } : {}),
      });
      return {
        exitCode: 0,
        timedOut: false,
        cancelled: turn.cancelled || stopReason === 'cancelled',
        agentSessionId: this._agentSessionId,
      };
    } catch (err) {
      const timedOut = err instanceof JsonRpcError && err.code === -32004;
      const exited = !this.client.isAlive;
      return {
        exitCode: 1,
        timedOut,
        cancelled: turn.cancelled,
        crashed: exited && !this.closed,
        errorMessage: err instanceof Error ? err.message : String(err),
        agentSessionId: this._agentSessionId,
      };
    } finally {
      if (turn.cancelTimer) clearTimeout(turn.cancelTimer);
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }

  async cancelTurn(runId: string): Promise<boolean> {
    const turn = this.activeTurn;
    if (!turn || turn.runId !== runId || !this._agentSessionId) {
      return false;
    }
    turn.cancelled = true;
    if (!turn.cancelTimer) {
      turn.cancelTimer = setTimeout(() => {
        if (this.activeTurn === turn) {
          this.client.proc.kill();
        }
      }, this.cancelGraceMs);
      (turn.cancelTimer as { unref?: () => void }).unref?.();
    }

    try {
      await this.client.notify('session/cancel', { sessionId: this._agentSessionId });
      return true;
    } catch {
      this.client.proc.kill();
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
