import {
  spawnPersistentProcess,
  type PersistentProcess,
  type PersistentSpawnSpec,
} from '../process.js';

export type JsonRpcId = number | string;

export const JSONRPC_BUSY_CODE = -32001;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INTERNAL_ERROR = -32603;

export class JsonRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

export function isJsonRpcBusyError(err: unknown): boolean {
  return err instanceof JsonRpcError && err.code === JSONRPC_BUSY_CODE;
}

export interface JsonRpcStdioOptions {
  /** Omit `"jsonrpc": "2.0"` on outbound frames (required by `codex app-server`). */
  omitJsonRpcHeader?: boolean;
  /** Default per-call timeout in ms (`0` disables timeout). Defaults to `60_000`. */
  defaultTimeoutMs?: number;
  onNonJsonLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface JsonRpcCallOptions {
  timeoutMs?: number;
}

export interface JsonRpcBusyBackoffOptions extends JsonRpcCallOptions {
  delaysMs?: number[];
}

export type JsonRpcRequestHandler = (
  method: string,
  params: unknown,
  id: JsonRpcId,
) => Promise<unknown> | unknown;

export type JsonRpcNotificationHandler = (method: string, params: unknown) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Zero-dependency NDJSON JSON-RPC stdio transport over `spawnPersistentProcess()`.
 * Supports both JSON-RPC 2.0 (ACP v1) and headerless JSON-RPC (`codex app-server`).
 */
export class JsonRpcStdioClient {
  private readonly omitJsonRpcHeader: boolean;
  private readonly defaultTimeoutMs: number;
  private readonly onNonJsonLine?: (line: string) => void;
  private readonly pending = new Map<JsonRpcId, PendingCall>();
  private readonly notificationHandlers = new Set<JsonRpcNotificationHandler>();
  private requestHandler: JsonRpcRequestHandler | null = null;
  private nextId = 0;
  private closed = false;
  private readonly unsubStdout: () => void;
  private readonly unsubStderr?: () => void;

  constructor(
    readonly proc: PersistentProcess,
    options: JsonRpcStdioOptions = {},
  ) {
    this.omitJsonRpcHeader = Boolean(options.omitJsonRpcHeader);
    this.defaultTimeoutMs = Math.max(0, options.defaultTimeoutMs ?? 60_000);
    this.onNonJsonLine = options.onNonJsonLine;

    this.unsubStdout = proc.onStdoutLine((line) => this.handleLine(line));
    if (options.onStderrLine) {
      this.unsubStderr = proc.onStderrLine(options.onStderrLine);
    }

    void proc.exited.then(({ exitCode, signal }) => {
      this.rejectAllPending(
        new JsonRpcError(
          -32000,
          `JSON-RPC process exited (code=${exitCode}${signal ? `, signal=${signal}` : ''})`,
        ),
      );
    });
  }

  static spawn(spec: PersistentSpawnSpec, options?: JsonRpcStdioOptions): JsonRpcStdioClient {
    return new JsonRpcStdioClient(spawnPersistentProcess(spec), options);
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  get isAlive(): boolean {
    return !this.closed && !this.proc.isExited;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private header(): Record<string, unknown> {
    return this.omitJsonRpcHeader ? {} : { jsonrpc: '2.0' };
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private sendJson(payload: Record<string, unknown>): Promise<void> {
    return this.proc.writeLine(JSON.stringify(payload));
  }

  private async handleServerRequest(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    if (!this.requestHandler) {
      await this.sendJson({
        ...this.header(),
        id,
        error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Method not found: ${method}` },
      }).catch(() => {});
      return;
    }

    try {
      const result = await this.requestHandler(method, params, id);
      await this.sendJson({ ...this.header(), id, result: result ?? null }).catch(() => {});
    } catch (err) {
      const code = err instanceof JsonRpcError ? err.code : JSONRPC_INTERNAL_ERROR;
      const message = err instanceof Error ? err.message : String(err);
      const data = err instanceof JsonRpcError ? err.data : undefined;
      await this.sendJson({
        ...this.header(),
        id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
      }).catch(() => {});
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('{')) {
      this.onNonJsonLine?.(line);
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.onNonJsonLine?.(line);
      return;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.onNonJsonLine?.(line);
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string';
    const hasMethod = typeof msg.method === 'string';

    // Response frame (id present, no method)
    if (hasId && !hasMethod) {
      const id = msg.id as JsonRpcId;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);

      if (msg.error !== undefined && msg.error !== null) {
        const errObj =
          typeof msg.error === 'object' ? (msg.error as Record<string, unknown>) : undefined;
        const code = typeof errObj?.code === 'number' ? errObj.code : JSONRPC_INTERNAL_ERROR;
        const message = typeof errObj?.message === 'string' ? errObj.message : 'JSON-RPC error';
        entry.reject(new JsonRpcError(code, message, errObj?.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Bidirectional server-to-client request (id + method)
    if (hasId && hasMethod) {
      void this.handleServerRequest(msg.id as JsonRpcId, msg.method as string, msg.params);
      return;
    }

    // Notification (method only)
    if (hasMethod) {
      const method = msg.method as string;
      const params = msg.params;
      for (const handler of this.notificationHandlers) {
        try {
          handler(method, params);
        } catch {
          // Notification listener failures must not break the transport loop.
        }
      }
    }
  }

  onRequest(handler: JsonRpcRequestHandler): () => void {
    this.requestHandler = handler;
    return () => {
      if (this.requestHandler === handler) {
        this.requestHandler = null;
      }
    };
  }

  onNotification(handler: JsonRpcNotificationHandler): () => void {
    this.notificationHandlers.add(handler);
    return () => {
      this.notificationHandlers.delete(handler);
    };
  }

  call<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: JsonRpcCallOptions,
  ): Promise<TResult> {
    if (!this.isAlive) {
      return Promise.reject(new JsonRpcError(-32000, `Cannot call '${method}': JSON-RPC transport is closed`));
    }

    this.nextId += 1;
    const id = this.nextId;
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<TResult>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new JsonRpcError(-32004, `JSON-RPC call '${method}' timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      (timer as { unref?: () => void } | null)?.unref?.();

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const payload: Record<string, unknown> = {
        ...this.header(),
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };

      this.sendJson(payload).catch((err) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  async callWithBusyBackoff<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: JsonRpcBusyBackoffOptions,
  ): Promise<TResult> {
    const delays = options?.delaysMs ?? [100, 250, 500];
    let attempt = 0;
    while (true) {
      try {
        return await this.call<TResult>(method, params, options);
      } catch (err) {
        if (!isJsonRpcBusyError(err) || attempt >= delays.length) {
          throw err;
        }
        await sleepMs(delays[attempt]!);
        attempt += 1;
      }
    }
  }

  notify(method: string, params?: unknown): Promise<void> {
    if (!this.isAlive) {
      return Promise.reject(new JsonRpcError(-32000, `Cannot notify '${method}': JSON-RPC transport is closed`));
    }
    return this.sendJson({
      ...this.header(),
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  async close(graceMs?: number): Promise<{ exitCode: number; signal: NodeJS.Signals | null }> {
    this.closed = true;
    this.unsubStdout();
    this.unsubStderr?.();
    this.rejectAllPending(new JsonRpcError(-32000, 'JSON-RPC transport closed'));
    return this.proc.shutdown(graceMs);
  }
}
