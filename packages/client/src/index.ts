import {
  PROTOCOL_VERSION,
  WINDOW_CHANNEL,
  isResponseEnvelope,
  isStreamEventEnvelope,
  isWindowMessage,
  makeRequest,
  type AgentId,
  type AgentInfo,
  type AgentStreamEvent,
  type CacheGetResult,
  type ChatRequest,
  type CompiledMcpConfig,
  type CoreEngine,
  type DetectResult,
  type HealthInfo,
  type McpServerSpec,
  type ProtocolError,
  type RequestType,
  type ResponseEnvelope,
  type Scope,
  type SessionCloseResult,
  type SessionWarmRequest,
  type SessionWarmResult,
  type SkillBundle,
  type ValidationResult,
  type WorkspaceInfo,
} from '@web-agent-link/protocol';
import { createTsCoreEngine } from '@web-agent-link/core-engine';

export class AgentLinkError extends Error {
  constructor(
    public readonly code: ProtocolError['code'],
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'AgentLinkError';
  }
}

export interface ClientTransport {
  post(message: unknown): void;
  subscribe(handler: (message: unknown) => void): () => void;
}

export interface SkillSyncInput {
  bundle: SkillBundle;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  allowScripts?: boolean;
}

export interface McpRegisterInput {
  spec: McpServerSpec;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  stdioApproved?: boolean;
}

export interface ManagedSkillSummary {
  id: string;
  version: string;
  scope: Scope;
  agentId: AgentId;
  targetPath: string;
  sha256: string;
  quarantinedFiles: string[];
  installedAt: string;
}

export interface ManagedMcpSummary {
  name: string;
  scope: Scope;
  agentId: AgentId;
  transport: McpServerSpec['transport'];
  url?: string;
  headerKeys: string[];
  envKeys: string[];
  allowedTools?: string[];
  registeredAt: string;
}

export interface AgentLinkClientOptions {
  transport?: ClientTransport;
  engine?: CoreEngine;
  requestTimeoutMs?: number;
  detectTimeoutMs?: number;
  onDisconnect?: (error: AgentLinkError) => void;
}

export interface StreamChatOptions {
  onEvent: (event: AgentStreamEvent) => void;
  signal?: AbortSignal;
  /** Optional animation-frame batching for `delta`/`thinking` events (`'raf' | 'none'`). Defaults to `'none'`. */
  frameBatching?: 'raf' | 'none';
}

export interface FrameBatcher {
  push(event: AgentStreamEvent): void;
  flush(): void;
  cancel(): void;
}

export function createFrameBatcher(
  onEvent: (event: AgentStreamEvent) => void,
  scheduleFrame?: (cb: () => void) => number,
  cancelFrame?: (handle: number) => void,
): FrameBatcher {
  const raf =
    scheduleFrame ??
    (typeof globalThis.requestAnimationFrame === 'function'
      ? (cb: () => void) => globalThis.requestAnimationFrame(cb)
      : null);
  const caf =
    cancelFrame ??
    (typeof globalThis.cancelAnimationFrame === 'function'
      ? (handle: number) => globalThis.cancelAnimationFrame(handle)
      : null);

  if (!raf) {
    return {
      push: onEvent,
      flush() {},
      cancel() {},
    };
  }

  let bufferedKind: 'delta' | 'thinking' | null = null;
  let bufferedText = '';
  let handle: number | null = null;

  const flush = () => {
    if (handle !== null) {
      caf?.(handle);
      handle = null;
    }
    if (bufferedKind !== null && bufferedText.length > 0) {
      const kind = bufferedKind;
      const text = bufferedText;
      bufferedKind = null;
      bufferedText = '';
      onEvent({ type: kind, text });
    }
  };

  return {
    push(event: AgentStreamEvent) {
      if (event.type === 'delta' || event.type === 'thinking') {
        if (bufferedKind !== null && bufferedKind !== event.type) {
          flush();
        }
        bufferedKind = event.type;
        bufferedText += event.text;
        if (handle === null) {
          handle = raf(() => {
            handle = null;
            flush();
          });
        }
        return;
      }
      flush();
      onEvent(event);
    },
    flush,
    cancel() {
      if (handle !== null) {
        caf?.(handle);
        handle = null;
      }
      bufferedKind = null;
      bufferedText = '';
    },
  };
}

function createWindowTransport(): ClientTransport {
  if (typeof window === 'undefined') {
    throw new Error('window transport is only available in browsers; pass a custom transport in tests/Node');
  }
  const targetOrigin = window.location.origin;

  if (typeof MessageChannel === 'function') {
    const channel = new MessageChannel();
    const port = channel.port1;
    let portConfirmed = false;
    let windowListenerAttached = false;
    let windowListener: ((event: MessageEvent) => void) | null = null;

    const detachWindowListener = () => {
      if (windowListenerAttached && windowListener) {
        window.removeEventListener('message', windowListener);
        windowListenerAttached = false;
      }
    };

    window.postMessage(
      {
        channel: WINDOW_CHANNEL,
        direction: 'port-init',
        protocol: PROTOCOL_VERSION,
      },
      targetOrigin,
      [channel.port2],
    );

    return {
      post(message: unknown) {
        port.postMessage(message);
      },
      subscribe(handler: (message: unknown) => void) {
        port.onmessage = (event: MessageEvent) => {
          if (!portConfirmed) {
            portConfirmed = true;
            detachWindowListener();
          }
          handler(event.data);
        };
        port.start?.();

        windowListener = (event: MessageEvent) => {
          if (event.source !== window) return;
          if (event.origin !== targetOrigin) return;
          if (!isWindowMessage(event.data, 'ext-to-page')) return;
          handler(event.data.message);
        };
        window.addEventListener('message', windowListener);
        windowListenerAttached = true;

        return () => {
          detachWindowListener();
          port.onmessage = null;
          port.close();
        };
      },
    };
  }

  return {
    post(message: unknown) {
      window.postMessage(
        {
          channel: WINDOW_CHANNEL,
          direction: 'page-to-ext',
          protocol: PROTOCOL_VERSION,
          message,
        },
        targetOrigin,
      );
    },
    subscribe(handler: (message: unknown) => void) {
      const listener = (event: MessageEvent) => {
        if (event.source !== window) return;
        if (event.origin !== targetOrigin) return;
        if (!isWindowMessage(event.data, 'ext-to-page')) return;
        handler(event.data.message);
      };
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
  };
}

interface PendingCall {
  resolve: (value: ResponseEnvelope) => void;
  reject: (err: Error) => void;
  onEvent?: (event: AgentStreamEvent) => void;
  timer?: ReturnType<typeof setTimeout>;
}

let reqSeq = 0;
function nextRequestId(): string {
  reqSeq += 1;
  return `al_${Date.now().toString(36)}_${reqSeq}`;
}

export class AgentLinkClient {
  private readonly transport: ClientTransport;
  private readonly engine: CoreEngine;
  private readonly requestTimeoutMs: number;
  private readonly detectTimeoutMs: number;
  private readonly onDisconnect?: (error: AgentLinkError) => void;
  private readonly pending = new Map<string, PendingCall>();
  private readonly unsubscribe: () => void;

  constructor(options: AgentLinkClientOptions = {}) {
    this.transport = options.transport ?? createWindowTransport();
    this.engine = options.engine ?? createTsCoreEngine();
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.detectTimeoutMs = options.detectTimeoutMs ?? 1_200;
    this.onDisconnect = options.onDisconnect;

    this.unsubscribe = this.transport.subscribe((raw) => {
      if (isStreamEventEnvelope(raw)) {
        const entry = this.pending.get(raw.id);
        entry?.onEvent?.(raw.event);
        return;
      }
      if (isResponseEnvelope(raw)) {
        const entry = this.pending.get(raw.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(raw.id);
        if (raw.ok) {
          entry.resolve(raw);
        } else {
          const err = raw.error;
          const linkErr = new AgentLinkError(
            err?.code ?? 'EXEC_FAILED',
            err?.message ?? 'AgentLink request failed',
            Boolean(err?.retryable),
          );
          if (linkErr.code === 'DISCONNECTED' || linkErr.code === 'HOST_MISSING') {
            this.onDisconnect?.(linkErr);
          }
          entry.reject(linkErr);
        }
      }
    });
  }

  dispose(): void {
    this.unsubscribe();
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new AgentLinkError('DISCONNECTED', 'Client disposed'));
      this.pending.delete(id);
    }
  }

  private call<TResp>(
    type: RequestType,
    payload?: unknown,
    timeoutMs = this.requestTimeoutMs,
    onEvent?: (event: AgentStreamEvent) => void,
  ): Promise<TResp> {
    const id = nextRequestId();
    return new Promise<TResp>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new AgentLinkError('TIMEOUT', `Timed out waiting for '${type}'`, true));
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: (resp) => resolve(resp.data as TResp),
        reject,
        onEvent,
        timer,
      });

      this.transport.post(makeRequest(id, type, payload));
    });
  }

  async detect(): Promise<DetectResult> {
    try {
      const res = await this.call<DetectResult>('detect', undefined, this.detectTimeoutMs);
      if (res.status === 'ready') {
        try {
          const health = await this.call<HealthInfo>('health', undefined, this.detectTimeoutMs);
          return {
            status: health.protocol === PROTOCOL_VERSION ? 'ready' : 'protocol-mismatch',
            protocol: health.protocol,
            extensionVersion: res.extensionVersion,
            hostVersion: health.version,
            origin: res.origin,
          };
        } catch (err) {
          if (err instanceof AgentLinkError && err.code === 'HOST_MISSING') {
            return {
              status: 'no-host',
              protocol: res.protocol,
              extensionVersion: res.extensionVersion,
              origin: res.origin,
              message: err.message,
            };
          }
          throw err;
        }
      }
      return res;
    } catch (err) {
      if (err instanceof AgentLinkError && err.code === 'TIMEOUT') {
        return {
          status: 'no-extension',
          message: 'AgentLink browser extension not detected.',
        };
      }
      if (err instanceof AgentLinkError && err.code === 'HOST_MISSING') {
        return { status: 'no-host', message: err.message };
      }
      throw err;
    }
  }

  async requestConsent(): Promise<DetectResult> {
    return this.call<DetectResult>('consent.request', undefined, this.requestTimeoutMs);
  }

  async health(): Promise<HealthInfo> {
    return this.call<HealthInfo>('health');
  }

  async listAgents(): Promise<AgentInfo[]> {
    const res = await this.call<{ agents: AgentInfo[] }>('agents.list');
    return res.agents;
  }

  async listWorkspaces(): Promise<WorkspaceInfo[]> {
    const res = await this.call<{ workspaces: WorkspaceInfo[] }>('workspaces.list');
    return res.workspaces;
  }

  async previewSkill(bundle: SkillBundle): Promise<ValidationResult & { digest: string | null }> {
    const validation = await this.engine.validateSkillBundle(bundle);
    let digest: string | null = null;
    try {
      digest = await this.engine.computeBundleDigest(bundle.files);
    } catch {
      digest = null;
    }
    return { ...validation, digest };
  }

  previewMcp(
    spec: McpServerSpec,
    agentId: AgentId = 'claude',
  ): { validation: ValidationResult; compiled: CompiledMcpConfig } {
    return {
      validation: this.engine.validateMcpSpec(spec),
      compiled: this.engine.compileMcpForAgent(spec, agentId),
    };
  }

  async listSkills(): Promise<ManagedSkillSummary[]> {
    const res = await this.call<{ skills: ManagedSkillSummary[] }>('skills.list');
    return res.skills;
  }

  async syncSkill(input: SkillSyncInput): Promise<{
    record: ManagedSkillSummary;
    writtenFiles: string[];
    quarantinedFiles: string[];
  }> {
    const validation = await this.engine.validateSkillBundle(input.bundle);
    if (!validation.valid) {
      const msg = validation.errors.join('; ');
      const isDigest = validation.errors.some((e) => e.toLowerCase().includes('digest mismatch'));
      const isPath = validation.errors.some((e) => e.toLowerCase().includes('unsafe path'));
      throw new AgentLinkError(isDigest ? 'DIGEST_MISMATCH' : isPath ? 'PATH_REJECTED' : 'INVALID_REQUEST', msg);
    }
    // User approval popup may stay open; allow extended timeout.
    return this.call('skills.sync', input, 120_000);
  }

  async removeSkill(input: { id: string; scope?: Scope; agentId?: AgentId }): Promise<{ removed: boolean }> {
    return this.call('skills.remove', input);
  }

  async listMcp(): Promise<ManagedMcpSummary[]> {
    const res = await this.call<{ servers: ManagedMcpSummary[] }>('mcp.list');
    return res.servers;
  }

  async registerMcp(input: McpRegisterInput): Promise<{ record: ManagedMcpSummary; backupPath?: string }> {
    const validation = this.engine.validateMcpSpec(input.spec);
    if (!validation.valid) {
      throw new AgentLinkError('INVALID_REQUEST', validation.errors.join('; '));
    }
    return this.call('mcp.register', input, 120_000);
  }

  async removeMcp(input: { name: string; scope?: Scope; agentId?: AgentId }): Promise<{ removed: boolean }> {
    return this.call('mcp.remove', input);
  }

  async cancelRun(runId: string): Promise<{ cancelled: boolean; runId: string }> {
    return this.call<{ cancelled: boolean; runId: string }>('run.cancel', { runId });
  }

  /**
   * Speculatively pre-warms a persistent CLI worker (e.g. on agent/workspace selection or input focus)
   * to minimize Turn-1 startup latency.
   */
  async warmSession(input: SessionWarmRequest): Promise<SessionWarmResult> {
    return this.call<SessionWarmResult>('session.warm', input);
  }

  /**
   * Explicitly closes and evicts warm worker(s) and ephemeral session artifacts for a sessionId.
   */
  async closeSession(sessionId: string): Promise<SessionCloseResult> {
    return this.call<SessionCloseResult>('session.close', { sessionId });
  }

  /**
   * Origin-isolated, expiring extension cache helpers.
   * Pass `{ secret: true }` to encrypt values at rest with the OS-backed per-origin DEK.
   */
  readonly cache = {
    get: async <T = unknown>(key: string): Promise<CacheGetResult & { value?: T }> =>
      this.call<CacheGetResult & { value?: T }>('cache.get', { key }),
    set: async (
      key: string,
      value: unknown,
      options?: { ttlMs?: number; secret?: boolean },
    ): Promise<{ stored: boolean; secret: boolean; expiresAt: number }> =>
      this.call('cache.set', {
        key,
        value,
        ...(options?.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options?.secret !== undefined ? { secret: options.secret } : {}),
      }),
    delete: async (key: string): Promise<{ deleted: boolean }> =>
      this.call('cache.delete', { key }),
    clear: async (): Promise<{ cleared: number }> =>
      this.call('cache.clear'),
  };

  async streamChat(
    req: ChatRequest,
    options: StreamChatOptions,
  ): Promise<{ runId: string; sessionId: string; exitCode: number; durationMs: number }> {
    let activeRunId: string | null = null;
    const onAbort = () => {
      if (activeRunId) {
        void this.cancelRun(activeRunId).catch(() => {});
      }
    };
    const batcher = options.frameBatching === 'raf' ? createFrameBatcher(options.onEvent) : null;

    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.call('chat.stream', req, 0, (event) => {
        if (event.type === 'run_queued' || event.type === 'run_started') {
          activeRunId = event.runId;
          if (options.signal?.aborted) {
            void this.cancelRun(event.runId).catch(() => {});
          }
        }
        if (batcher) {
          batcher.push(event);
        } else {
          options.onEvent(event);
        }
      });
    } finally {
      batcher?.flush();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }
}

export * from '@web-agent-link/protocol';
export * from './fallback.js';
export * from './claude.js';
export * from './codex.js';
export * from './copilot.js';
export * from './opencode.js';
export * from './gemini.js';
export * from './agy.js';
export * from './cursor.js';
export * from './kiro.js';
export * from './grok.js';
export {
  createTsCoreEngine,
  normalizeSafeRelativePath,
  parseSkillFrontmatter,
  getAgentSkillPaths,
  mergeMcpConfig,
  removeMcpFromConfig,
} from '@web-agent-link/core-engine';
