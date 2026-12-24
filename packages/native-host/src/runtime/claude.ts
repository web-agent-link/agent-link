import type {
  AgentStreamEvent,
  ClaudeMcpServerStatus,
  ClaudePermissionDenial,
  ClaudeUsageMetrics,
} from '@web-agent-link/protocol';
import {
  STDIN_PROMPT_THRESHOLD_BYTES,
  type BuiltCommand,
  type LineStreamParser,
  type NormalizedRunRequest,
} from './types.js';
import { spawnPersistentProcess, type PersistentProcess } from '../process.js';
import type { ResolvedExecutable } from './resolve-bin.js';
import { PermissionBroker } from './permissions.js';
import type {
  WorkerDynamicConfig,
  WorkerTransport,
  WorkerTurnOutcome,
  WorkerTurnRequest,
} from './worker-pool.js';

/** Claude CLI multi-turn stdin truncation guard (`claude-code#58648`, ~146 KiB limit). */
export const CLAUDE_TURN2_STDIN_LIMIT_BYTES = 128 * 1024;
export const CLAUDE_INTERRUPT_GRACE_MS = 2_000;

function mapBasePermissionMode(mode: NormalizedRunRequest['permissionMode']): string {
  if (mode === 'workspace-write') return 'acceptEdits';
  if (mode === 'default') return 'default';
  return 'plan';
}

function resolveEffectiveClaudePermissionMode(
  mode: NormalizedRunRequest['permissionMode'],
  override: string | undefined,
  allowUnsafeModes: boolean | undefined,
): string {
  let perm = mapBasePermissionMode(mode);
  if (override) {
    if (override === 'bypassPermissions' && !allowUnsafeModes) {
      perm = mapBasePermissionMode(mode);
    } else {
      perm = override;
    }
  }
  return perm;
}

function appendClaudeCommonFlags(args: string[], req: NormalizedRunRequest): void {
  const opts = req.claude;
  if (req.model) args.push('--model', req.model);

  const resumeId = req.agentSessionId;
  if (resumeId) {
    args.push('--resume', resumeId);
    if (opts?.forkSession) args.push('--fork-session');
  } else if (opts?.continueLast) {
    args.push('--continue');
  } else if (opts?.agentSessionId) {
    args.push('--session-id', opts.agentSessionId);
  }

  if (opts?.allowedTools?.length) {
    args.push('--allowedTools', opts.allowedTools.join(','));
  }
  if (opts?.disallowedTools?.length) {
    args.push('--disallowedTools', opts.disallowedTools.join(','));
  }
  if (opts?.tools) {
    args.push('--tools', opts.tools.join(','));
  }
  if (opts?.systemPrompt) {
    args.push('--system-prompt', opts.systemPrompt);
  }
  if (opts?.appendSystemPrompt) {
    args.push('--append-system-prompt', opts.appendSystemPrompt);
  }
  if (typeof opts?.maxTurns === 'number' && Number.isInteger(opts.maxTurns) && opts.maxTurns >= 1) {
    args.push('--max-turns', String(opts.maxTurns));
  }
  if (typeof opts?.maxBudgetUsd === 'number' && opts.maxBudgetUsd > 0) {
    args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  }
  if (opts?.fallbackModel) {
    args.push('--fallback-model', opts.fallbackModel);
  }
  if (opts?.effort) {
    args.push('--effort', opts.effort);
  }
  if (opts?.jsonSchema) {
    args.push('--json-schema', JSON.stringify(opts.jsonSchema));
  }
  if (opts?.settingSources?.length) {
    args.push('--setting-sources', opts.settingSources.join(','));
  }
  if (opts?.bare) {
    args.push('--bare');
  }
  if (opts?.addDirs?.length) {
    for (const dir of opts.addDirs) {
      if (dir.trim()) args.push('--add-dir', dir.trim());
    }
  }
  if (req.sessionSkillsDir) {
    args.push('--add-dir', req.sessionSkillsDir);
  }
  if (req.mcpConfigFile) {
    args.push('--mcp-config', req.mcpConfigFile);
  } else if (opts?.inlineMcpConfig) {
    args.push('--mcp-config', JSON.stringify(opts.inlineMcpConfig));
  }
  if (opts?.strictMcpConfig) {
    args.push('--strict-mcp-config');
  }
  if (opts?.inlineSettings) {
    args.push('--settings', JSON.stringify(opts.inlineSettings));
  }
  if (opts?.inlineAgents) {
    args.push('--agents', JSON.stringify(opts.inlineAgents));
  }
  if (opts?.pluginDirs?.length) {
    for (const dir of opts.pluginDirs) {
      if (dir.trim()) args.push('--plugin-dir', dir.trim());
    }
  }
  if (opts?.disableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (opts?.outputStyle) {
    args.push('--output-style', opts.outputStyle);
  }
}

function summarizeOutput(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.length > 1000 ? `${content.slice(0, 1000)}…` : content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          return item.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    if (!texts) return undefined;
    return texts.length > 1000 ? `${texts.slice(0, 1000)}…` : texts;
  }
  return undefined;
}

export function buildClaudeArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const perm = resolveEffectiveClaudePermissionMode(
    req.permissionMode,
    req.claude?.permissionModeOverride,
    req.allowUnsafeModes,
  );
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode', perm,
  ];
  appendClaudeCommonFlags(args, req);

  if (Buffer.byteLength(req.prompt, 'utf8') > STDIN_PROMPT_THRESHOLD_BYTES) {
    return { args, stdinText: req.prompt };
  }
  args.push(req.prompt);
  return { args };
}

export function buildClaudePersistentArgs(req: NormalizedRunRequest): string[] {
  const perm = resolveEffectiveClaudePermissionMode(
    req.permissionMode,
    req.claude?.permissionModeOverride,
    req.allowUnsafeModes,
  );
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', perm,
  ];
  appendClaudeCommonFlags(args, req);
  return args;
}

export function createClaudeStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
): LineStreamParser {
  const toolNamesById = new Map<string, string>();
  let sawStreamText = false;
  let sawStreamThinking = false;

  const resetStreamFlags = () => {
    sawStreamText = false;
    sawStreamThinking = false;
  };

  return {
    pushStdoutLine(line: string) {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        emit({ type: 'delta', text: `${line}\n` });
        return;
      }

      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;

        if (typeof obj.session_id === 'string') {
          emit({ type: 'session', sessionId, agentSessionId: obj.session_id });
        }

        if (obj.type === 'system' && obj.subtype === 'init') {
          const mcpServers = Array.isArray(obj.mcp_servers)
            ? (obj.mcp_servers as Array<Record<string, unknown>>)
                .filter((s) => typeof s?.name === 'string')
                .map(
                  (s): ClaudeMcpServerStatus => ({
                    name: String(s.name),
                    status: typeof s.status === 'string' ? s.status : 'unknown',
                    ...(typeof s.error === 'string' ? { error: s.error } : {}),
                  }),
                )
            : undefined;

          emit({
            type: 'init',
            ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
            ...(Array.isArray(obj.tools) ? { tools: obj.tools.map(String) } : {}),
            ...(mcpServers ? { mcpServers } : {}),
            ...(Array.isArray(obj.slash_commands)
              ? { slashCommands: obj.slash_commands.map(String) }
              : {}),
            ...(Array.isArray(obj.skills) ? { skills: obj.skills.map(String) } : {}),
            ...(Array.isArray(obj.agents) ? { agents: obj.agents.map(String) } : {}),
            ...(typeof obj.permissionMode === 'string'
              ? { permissionMode: obj.permissionMode }
              : {}),
          });
          return;
        }

        if (obj.type === 'assistant' && typeof obj.message === 'object' && obj.message !== null) {
          const msg = obj.message as { model?: unknown; content?: Array<Record<string, unknown>> };
          const isSynthetic = msg.model === '<synthetic>';
          for (const block of msg.content ?? []) {
            if (block.type === 'text' && typeof block.text === 'string') {
              if (!sawStreamText || isSynthetic) {
                emit({ type: 'delta', text: block.text });
              }
            } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
              if (!sawStreamThinking || isSynthetic) {
                emit({ type: 'thinking', text: block.thinking });
              }
            } else if (block.type === 'tool_use' && typeof block.name === 'string') {
              const toolUseId = typeof block.id === 'string' ? block.id : undefined;
              if (toolUseId) toolNamesById.set(toolUseId, block.name);
              emit({
                type: 'tool_use',
                name: block.name,
                ...(toolUseId ? { toolUseId } : {}),
                ...(block.input !== undefined ? { input: block.input } : {}),
              });
            }
          }
          return;
        }

        if (obj.type === 'user' && typeof obj.message === 'object' && obj.message !== null) {
          resetStreamFlags();
          const msg = obj.message as { content?: Array<Record<string, unknown>> };
          for (const block of msg.content ?? []) {
            if (block.type === 'tool_result') {
              const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
              const name = (toolUseId && toolNamesById.get(toolUseId)) || 'tool';
              const output = summarizeOutput(block.content);
              emit({
                type: 'tool_result',
                name,
                ...(toolUseId ? { toolUseId } : {}),
                ok: block.is_error !== true,
                ...(output !== undefined ? { output } : {}),
              });
            }
          }
          return;
        }

        if (obj.type === 'stream_event' && typeof obj.event === 'object' && obj.event !== null) {
          const ev = obj.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } };
          if (ev.type === 'message_start') {
            resetStreamFlags();
            return;
          }
          if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            sawStreamText = true;
            emit({ type: 'delta', text: ev.delta.text });
          } else if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
            sawStreamThinking = true;
            emit({ type: 'thinking', text: ev.delta.thinking });
          }
          return;
        }

        if (obj.type === 'result') {
          resetStreamFlags();
          const rawUsage =
            typeof obj.usage === 'object' && obj.usage !== null
              ? (obj.usage as Record<string, unknown>)
              : undefined;
          const usage: ClaudeUsageMetrics | undefined = rawUsage
            ? {
                ...(typeof rawUsage.input_tokens === 'number'
                  ? { inputTokens: rawUsage.input_tokens }
                  : {}),
                ...(typeof rawUsage.output_tokens === 'number'
                  ? { outputTokens: rawUsage.output_tokens }
                  : {}),
                ...(typeof rawUsage.cache_read_input_tokens === 'number'
                  ? { cacheReadInputTokens: rawUsage.cache_read_input_tokens }
                  : {}),
                ...(typeof rawUsage.cache_creation_input_tokens === 'number'
                  ? { cacheCreationInputTokens: rawUsage.cache_creation_input_tokens }
                  : {}),
              }
            : undefined;

          const permissionDenials: ClaudePermissionDenial[] | undefined = Array.isArray(
            obj.permission_denials,
          )
            ? (obj.permission_denials as Array<Record<string, unknown>>)
                .filter((d) => typeof d?.tool_name === 'string')
                .map((d) => ({
                  toolName: String(d.tool_name),
                  ...(typeof d.tool_use_id === 'string' ? { toolUseId: d.tool_use_id } : {}),
                  ...(d.tool_input !== undefined ? { toolInput: d.tool_input } : {}),
                }))
            : undefined;

          // Do not re-emit `obj.result` as delta to avoid duplicating streamed text.
          emit({
            type: 'result_meta',
            ...(typeof obj.total_cost_usd === 'number'
              ? { totalCostUsd: obj.total_cost_usd }
              : {}),
            ...(typeof obj.num_turns === 'number' ? { numTurns: obj.num_turns } : {}),
            ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
            ...(typeof obj.stop_reason === 'string' ? { stopReason: obj.stop_reason } : {}),
            ...(typeof obj.is_error === 'boolean' ? { isError: obj.is_error } : {}),
            ...(obj.structured_output !== undefined
              ? { structuredOutput: obj.structured_output }
              : {}),
            ...(permissionDenials?.length ? { permissionDenials } : {}),
          });
          return;
        }
      } catch {
        emit({ type: 'delta', text: `${line}\n` });
      }
    },
    pushStderrLine(line: string) {
      if (line.trim()) emit({ type: 'stderr', text: `${line}\n` });
    },
  };
}

export interface ClaudeDuplexOptions {
  permissionBroker?: PermissionBroker;
  allowUnsafeModes?: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
  initialPermissionMode?: NormalizedRunRequest['permissionMode'];
  initialModel?: string;
  initialAgentSessionId?: string;
  interruptGraceMs?: number;
  controlTimeoutMs?: number;
}

interface ActiveClaudeTurn {
  runId: string;
  sessionId: string;
  permissionMode: NormalizedRunRequest['permissionMode'];
  onEvent: (event: AgentStreamEvent) => void;
  parser: LineStreamParser;
  cancelled: boolean;
  timedOut: boolean;
  settled: boolean;
  turnTimer: ReturnType<typeof setTimeout> | null;
  interruptTimer: ReturnType<typeof setTimeout> | null;
  resolve: (outcome: WorkerTurnOutcome) => void;
}

interface PendingControlRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent bidirectional Claude Code `stream-json` worker transport.
 * Supports non-destructive `control_request` interrupts, dynamic `set_permission_mode`/`set_model`,
 * `can_use_tool` permission routing via `PermissionBroker`, stray `task-notification` filtering,
 * and the >128 KiB Turn-2+ stdin truncation recycle guard (`claude-code#58648`).
 */
export class ClaudeDuplexTransport implements WorkerTransport {
  readonly kind = 'stream-json' as const;
  private readonly permissionBroker: PermissionBroker;
  private readonly allowUnsafeModes: boolean;
  private readonly allowedTools?: string[];
  private readonly disallowedTools?: string[];
  private readonly interruptGraceMs: number;
  private readonly controlTimeoutMs: number;
  private currentPermissionMode: NormalizedRunRequest['permissionMode'];
  private currentModel?: string;
  private _agentSessionId?: string;
  private completedTurnCount = 0;
  private controlSeq = 0;
  private currentTurn: ActiveClaudeTurn | null = null;
  private readonly pendingControls = new Map<string, PendingControlRequest>();
  private closed = false;
  private readonly unsubStdout: () => void;
  private readonly unsubStderr: () => void;

  constructor(
    readonly proc: PersistentProcess,
    options: ClaudeDuplexOptions = {},
  ) {
    this.permissionBroker = options.permissionBroker ?? new PermissionBroker();
    this.allowUnsafeModes = Boolean(options.allowUnsafeModes);
    this.allowedTools = options.allowedTools;
    this.disallowedTools = options.disallowedTools;
    this.interruptGraceMs = Math.max(50, options.interruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS);
    this.controlTimeoutMs = Math.max(100, options.controlTimeoutMs ?? 3_000);
    this.currentPermissionMode = options.initialPermissionMode ?? 'read-only';
    this.currentModel = options.initialModel;
    this._agentSessionId = options.initialAgentSessionId;

    this.unsubStdout = proc.onStdoutLine((line) => this.handleStdoutLine(line));
    this.unsubStderr = proc.onStderrLine((line) => {
      if (line.trim() && this.currentTurn) {
        this.currentTurn.parser.pushStderrLine(line);
      }
    });

    void proc.exited.then(({ exitCode, signal }) => {
      const err = new Error(
        `Claude worker exited (code=${exitCode}${signal ? `, signal=${signal}` : ''})`,
      );
      for (const [reqId, pending] of this.pendingControls.entries()) {
        clearTimeout(pending.timer);
        this.pendingControls.delete(reqId);
        pending.reject(err);
      }
      if (this.currentTurn && !this.currentTurn.settled) {
        this.settleTurn({
          exitCode,
          timedOut: this.currentTurn.timedOut,
          cancelled: this.currentTurn.cancelled,
          crashed: !this.closed,
          errorMessage: err.message,
          ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
        });
      }
    });
  }

  static spawn(
    resolved: ResolvedExecutable,
    req: NormalizedRunRequest,
    options?: ClaudeDuplexOptions,
  ): ClaudeDuplexTransport {
    const args = [...resolved.baseArgs, ...buildClaudePersistentArgs(req)];
    const proc = spawnPersistentProcess({
      executable: resolved.executable,
      args,
      cwd: req.cwd,
    });
    return new ClaudeDuplexTransport(proc, {
      allowUnsafeModes: req.allowUnsafeModes,
      allowedTools: req.claude?.allowedTools,
      disallowedTools: req.claude?.disallowedTools,
      initialPermissionMode: req.permissionMode,
      initialModel: req.model,
      initialAgentSessionId: req.agentSessionId,
      ...options,
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  get agentSessionId(): string | undefined {
    return this._agentSessionId;
  }

  get isAlive(): boolean {
    return !this.closed && !this.proc.isExited;
  }

  private settleTurn(outcome: WorkerTurnOutcome): void {
    const turn = this.currentTurn;
    if (!turn || turn.settled) return;
    turn.settled = true;
    this.currentTurn = null;
    if (turn.turnTimer) clearTimeout(turn.turnTimer);
    if (turn.interruptTimer) clearTimeout(turn.interruptTimer);
    turn.resolve(outcome);
  }

  private sendControlRequest(
    request: Record<string, unknown>,
    prefix = 'ctl',
  ): Promise<Record<string, unknown>> {
    if (!this.isAlive) {
      return Promise.reject(new Error('Claude worker is not alive'));
    }
    this.controlSeq += 1;
    const requestId = `${prefix}_${this.controlSeq}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControls.delete(requestId);
        reject(new Error(`Claude control_request '${String(request.subtype)}' timed out`));
      }, this.controlTimeoutMs);
      (timer as { unref?: () => void }).unref?.();

      this.pendingControls.set(requestId, { resolve, reject, timer });
      this.proc
        .writeLine(
          JSON.stringify({
            type: 'control_request',
            request_id: requestId,
            request,
          }),
        )
        .catch((err) => {
          const entry = this.pendingControls.get(requestId);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pendingControls.delete(requestId);
          entry.reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  private async handlePermissionRequest(
    requestId: string,
    request: Record<string, unknown>,
  ): Promise<void> {
    const tool = typeof request.tool_name === 'string' ? request.tool_name : 'tool';
    const input = request.input;
    const summary =
      typeof input === 'object' && input !== null
        ? JSON.stringify(input).slice(0, 200)
        : String(input ?? '');

    const decision = await this.permissionBroker.decide(
      {
        requestId,
        tool,
        summary,
        input,
        permissionMode: this.currentTurn?.permissionMode ?? this.currentPermissionMode,
        allowUnsafeModes: this.allowUnsafeModes,
        allowedTools: this.allowedTools,
        disallowedTools: this.disallowedTools,
      },
      this.currentTurn?.onEvent,
    );

    const response = decision.allow
      ? { behavior: 'allow', updatedInput: input ?? {} }
      : { behavior: 'deny', message: decision.reason ?? `Tool '${tool}' denied` };

    await this.proc
      .writeLine(
        JSON.stringify({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response,
          },
        }),
      )
      .catch(() => {});
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let obj: Record<string, unknown> | null = null;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = null;
      }
    }

    if (obj) {
      if (typeof obj.session_id === 'string') {
        this._agentSessionId = obj.session_id;
      }

      if (obj.type === 'control_response' && typeof obj.response === 'object' && obj.response !== null) {
        const resp = obj.response as Record<string, unknown>;
        const reqId = typeof resp.request_id === 'string' ? resp.request_id : undefined;
        if (reqId) {
          const pending = this.pendingControls.get(reqId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingControls.delete(reqId);
            if (resp.subtype === 'error') {
              pending.reject(new Error(typeof resp.error === 'string' ? resp.error : 'Control request failed'));
            } else {
              pending.resolve(resp);
            }
          }
        }
        return;
      }

      if (obj.type === 'control_request' && typeof obj.request === 'object' && obj.request !== null) {
        const requestId = typeof obj.request_id === 'string' ? obj.request_id : '';
        const request = obj.request as Record<string, unknown>;
        if (request.subtype === 'can_use_tool' && requestId) {
          void this.handlePermissionRequest(requestId, request);
          return;
        }
      }

      if (obj.type === 'result') {
        const origin = obj.origin as { kind?: unknown } | undefined;
        // Ignore autonomous background task notifications while awaiting user turn completion.
        if (origin?.kind === 'task-notification') {
          return;
        }
        if (this.currentTurn) {
          this.currentTurn.parser.pushStdoutLine(line);
          this.completedTurnCount += 1;
          const isErr = obj.is_error === true;
          this.settleTurn({
            exitCode: isErr ? 1 : 0,
            timedOut: this.currentTurn.timedOut,
            cancelled: this.currentTurn.cancelled,
            ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
          });
        }
        return;
      }
    }

    this.currentTurn?.parser.pushStdoutLine(line);
  }

  async executeTurn(req: WorkerTurnRequest): Promise<WorkerTurnOutcome> {
    if (!this.isAlive) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        errorMessage: 'Claude worker is not alive',
        ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
      };
    }

    // Guard against Claude CLI ~146 KiB multi-turn stdin truncation bug (claude-code#58648).
    if (
      this.completedTurnCount >= 1 &&
      Buffer.byteLength(req.prompt, 'utf8') > CLAUDE_TURN2_STDIN_LIMIT_BYTES
    ) {
      return {
        exitCode: 1,
        timedOut: false,
        cancelled: false,
        crashed: true,
        recycle: true,
        errorMessage: `Turn-2+ prompt exceeds ${CLAUDE_TURN2_STDIN_LIMIT_BYTES} bytes; recycling worker with --resume`,
        ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
      };
    }

    if (this.currentTurn) {
      throw new Error('ClaudeDuplexTransport already has an active turn');
    }

    this.currentPermissionMode = req.permissionMode;
    const parser = createClaudeStreamParser((event) => {
      if (event.type === 'session') {
        this._agentSessionId = event.agentSessionId;
      }
      req.onEvent(event);
    }, req.sessionId);

    return new Promise<WorkerTurnOutcome>((resolve) => {
      const turn: ActiveClaudeTurn = {
        runId: req.runId,
        sessionId: req.sessionId,
        permissionMode: req.permissionMode,
        onEvent: req.onEvent,
        parser,
        cancelled: false,
        timedOut: false,
        settled: false,
        turnTimer: null,
        interruptTimer: null,
        resolve,
      };
      this.currentTurn = turn;

      if (req.timeoutMs > 0) {
        turn.turnTimer = setTimeout(() => {
          if (turn.settled) return;
          turn.timedOut = true;
          void this.cancelTurn(req.runId);
        }, req.timeoutMs);
        (turn.turnTimer as { unref?: () => void }).unref?.();
      }

      const frame = JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: req.prompt }],
        },
      });

      this.proc.writeLine(frame).catch((err) => {
        this.settleTurn({
          exitCode: 1,
          timedOut: false,
          cancelled: turn.cancelled,
          crashed: true,
          errorMessage: err instanceof Error ? err.message : String(err),
          ...(this._agentSessionId ? { agentSessionId: this._agentSessionId } : {}),
        });
      });
    });
  }

  async cancelTurn(runId: string): Promise<boolean> {
    const turn = this.currentTurn;
    if (!turn || turn.settled || turn.runId !== runId) {
      return false;
    }
    turn.cancelled = true;
    if (!turn.interruptTimer) {
      turn.interruptTimer = setTimeout(() => {
        if (!turn.settled) {
          this.proc.kill();
        }
      }, this.interruptGraceMs);
      (turn.interruptTimer as { unref?: () => void }).unref?.();
    }

    try {
      await this.sendControlRequest({ subtype: 'interrupt' }, 'int');
      return true;
    } catch {
      this.proc.kill();
      return false;
    }
  }

  async updateConfig(update: WorkerDynamicConfig): Promise<boolean> {
    if (!this.isAlive) return false;
    try {
      if (update.permissionMode && update.permissionMode !== this.currentPermissionMode) {
        const mapped = resolveEffectiveClaudePermissionMode(
          update.permissionMode,
          undefined,
          this.allowUnsafeModes,
        );
        await this.sendControlRequest({ subtype: 'set_permission_mode', mode: mapped });
        this.currentPermissionMode = update.permissionMode;
      }
      if (update.model !== undefined && update.model !== this.currentModel) {
        await this.sendControlRequest({ subtype: 'set_model', model: update.model });
        this.currentModel = update.model;
      }
      return true;
    } catch {
      return false;
    }
  }

  async steer(prompt: string): Promise<boolean> {
    if (!this.isAlive || !this.currentTurn || this.currentTurn.settled) {
      return false;
    }
    try {
      await this.proc.writeLine(
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'text', text: prompt }],
          },
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.unsubStdout();
    this.unsubStderr();
    for (const [reqId, pending] of this.pendingControls.entries()) {
      clearTimeout(pending.timer);
      this.pendingControls.delete(reqId);
      pending.reject(new Error('Claude worker closed'));
    }
    await this.proc.shutdown();
  }
}
