import {
  PROTOCOL_VERSION,
  isInternalOnlyRequestType,
  isRequestEnvelope,
  isStreamEventEnvelope,
  makeError,
  makeErrorResponse,
  makeRequest,
  makeResponse,
  type DetectResult,
  type HostOutboundMessage,
  type RequestEnvelope,
} from '@web-agent-link/protocol';
import { ChunkReassembler } from './chunk-reassembler.js';
import {
  checkOriginDecision,
  isAllowedWebOrigin,
  normalizeOrigin,
  type ConsentMap,
} from './consent.js';
import {
  applyMcpApprovalDecision,
  applySkillApprovalDecision,
  type AuditLogEntry,
  type McpApprovalDecision,
  type McpApprovalPayload,
  type SkillApprovalDecision,
  type SkillApprovalPayload,
} from './approval.js';

export interface RoutePort {
  readonly origin: string | null;
  postMessage(msg: unknown): void;
  disconnect(): void;
}

export interface NativeHostPort {
  postMessage(msg: unknown): void;
  disconnect(): void;
}

export const DEFAULT_HOST_IDLE_DISCONNECT_MS = 120_000;
export const DEFAULT_KEEPALIVE_INTERVAL_MS = 25_000;

export interface BridgeRouterDeps {
  extensionVersion: string;
  getConsents: () => Promise<ConsentMap>;
  connectNative: (callbacks: {
    onMessage: (raw: unknown) => void;
    onDisconnect: (errorMessage: string) => void;
  }) => NativeHostPort | null;
  getLastHostError: () => string | null;
  setLastHostError: (err: string | null) => void;
  getOriginKey?: (origin: string) => Promise<string>;
  hostIdleDisconnectMs?: number;
  keepaliveIntervalMs?: number;
  onConsentRequested?: (origin: string) => void;
  requestSkillApproval?: (origin: string, payload: SkillApprovalPayload) => Promise<SkillApprovalDecision>;
  requestMcpApproval?: (origin: string, payload: McpApprovalPayload) => Promise<McpApprovalDecision>;
  handleCacheRequest?: (origin: string, req: RequestEnvelope) => Promise<HostOutboundMessage>;
  onAudit?: (entry: AuditLogEntry) => void;
}

interface HostRoute {
  port: RoutePort;
  origin: string;
  pageReqId: string;
  type: RequestEnvelope['type'];
  runId?: string;
}

export class BridgeRouter {
  private nativePort: NativeHostPort | null = null;
  private readonly reassembler = new ChunkReassembler();
  private readonly requestRoutes = new Map<string, HostRoute>();
  private readonly activePorts = new Map<RoutePort, string>();
  private readonly originKeysByOrigin = new Map<string, string>();
  private readonly hostIdleDisconnectMs: number;
  private readonly keepaliveIntervalMs: number;
  private idleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private hostReqSeq = 0;
  private cancelSeq = 0;
  private revokeSeq = 0;
  private keepaliveSeq = 0;
  private readonly internalWaiters = new Map<
    string,
    { resolve: (msg: HostOutboundMessage) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(private readonly deps: BridgeRouterDeps) {
    this.hostIdleDisconnectMs = Math.max(0, deps.hostIdleDisconnectMs ?? DEFAULT_HOST_IDLE_DISCONNECT_MS);
    this.keepaliveIntervalMs = Math.max(0, deps.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS);
  }

  private clearIdleTimer(): void {
    if (this.idleDisconnectTimer !== null) {
      clearTimeout(this.idleDisconnectTimer);
      this.idleDisconnectTimer = null;
    }
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  private ensureKeepalive(): void {
    if (!this.nativePort || this.keepaliveIntervalMs <= 0 || this.keepaliveTimer !== null) {
      return;
    }
    const timer = setInterval(() => {
      if (
        !this.nativePort ||
        (this.requestRoutes.size === 0 && this.internalWaiters.size === 0 && this.idleDisconnectTimer === null)
      ) {
        this.stopKeepalive();
        return;
      }
      this.keepaliveSeq += 1;
      try {
        this.nativePort.postMessage(makeRequest(`ka_${this.keepaliveSeq}`, 'ping'));
      } catch {
        this.stopKeepalive();
      }
    }, this.keepaliveIntervalMs);
    (timer as { unref?: () => void }).unref?.();
    this.keepaliveTimer = timer;
  }

  private releaseNativePortNow(): void {
    this.clearIdleTimer();
    this.stopKeepalive();
    if (this.nativePort) {
      const port = this.nativePort;
      this.nativePort = null;
      port.disconnect();
    }
  }

  dispose(): void {
    this.releaseNativePortNow();
    for (const waiter of this.internalWaiters.values()) {
      clearTimeout(waiter.timer);
    }
    this.internalWaiters.clear();
  }

  private nextHostReqId(): string {
    this.hostReqSeq += 1;
    return `h_${this.hostReqSeq}`;
  }

  get isHostConnected(): boolean {
    return this.nativePort !== null;
  }

  registerPort(port: RoutePort): void {
    const origin = port.origin ? normalizeOrigin(port.origin) : null;
    if (origin) this.activePorts.set(port, origin);
  }

  unregisterPort(port: RoutePort): void {
    this.activePorts.delete(port);
    for (const [hostReqId, route] of this.requestRoutes.entries()) {
      if (route.port === port) {
        if (route.type === 'chat.stream' && this.nativePort) {
          this.cancelSeq += 1;
          const cancelPayload = route.runId ? { runId: route.runId } : { requestId: hostReqId };
          try {
            this.nativePort.postMessage(
              makeRequest(`c_${this.cancelSeq}`, 'run.cancel', cancelPayload),
            );
          } catch {
            // Host port may already be closing.
          }
        }
        this.requestRoutes.delete(hostReqId);
      }
    }
    this.maybeReleaseNativePort();
  }

  revokeOrigin(origin: string): number {
    const norm = normalizeOrigin(origin);
    if (!norm) return 0;

    let closed = 0;
    for (const [hostReqId, route] of this.requestRoutes.entries()) {
      if (route.origin === norm) {
        try {
          route.port.postMessage(
            makeErrorResponse(route.pageReqId, makeError('ORIGIN_DENIED', `Access revoked for '${norm}'`)),
          );
        } catch {
          // Port may already be closed.
        }
        this.requestRoutes.delete(hostReqId);
      }
    }

    for (const [port, portOrigin] of this.activePorts.entries()) {
      if (portOrigin === norm) {
        this.activePorts.delete(port);
        closed += 1;
        try {
          port.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    }

    const originKey = this.originKeysByOrigin.get(norm);
    if (originKey && this.nativePort) {
      this.revokeSeq += 1;
      try {
        this.nativePort.postMessage(
          makeRequest(`rev_${this.revokeSeq}`, 'origin.revoke', { originKey }),
        );
      } catch {
        // Native host may already be disconnecting.
      }
    }

    this.maybeReleaseNativePort();
    return closed;
  }

  private maybeReleaseNativePort(): void {
    if (!this.nativePort) {
      this.clearIdleTimer();
      this.stopKeepalive();
      return;
    }
    if (this.requestRoutes.size > 0 || this.internalWaiters.size > 0) {
      this.clearIdleTimer();
      this.ensureKeepalive();
      return;
    }
    if (this.hostIdleDisconnectMs <= 0) {
      this.releaseNativePortNow();
      return;
    }
    if (this.idleDisconnectTimer !== null) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleDisconnectTimer = null;
      if (this.requestRoutes.size === 0 && this.internalWaiters.size === 0) {
        this.releaseNativePortNow();
      }
    }, this.hostIdleDisconnectMs);
    (timer as { unref?: () => void }).unref?.();
    this.idleDisconnectTimer = timer;
    this.ensureKeepalive();
  }

  private ensureNativePort(): NativeHostPort | null {
    this.clearIdleTimer();
    if (this.nativePort) {
      this.ensureKeepalive();
      return this.nativePort;
    }
    this.deps.setLastHostError(null);

    const port = this.deps.connectNative({
      onMessage: (raw) => {
        try {
          const msg = this.reassembler.push(raw);
          if (!msg) return;
          this.dispatchHostMessage(msg);
        } catch (err) {
          this.deps.setLastHostError(err instanceof Error ? err.message : String(err));
        }
      },
      onDisconnect: (errMsg) => {
        this.clearIdleTimer();
        this.stopKeepalive();
        this.deps.setLastHostError(errMsg);
        this.nativePort = null;
        this.reassembler.clear();
        const isMissing = /not found|specified native messaging host/i.test(errMsg);
        const code = isMissing ? 'HOST_MISSING' : 'DISCONNECTED';

        for (const route of this.requestRoutes.values()) {
          try {
            route.port.postMessage(makeErrorResponse(route.pageReqId, makeError(code, errMsg, !isMissing)));
          } catch {
            // Tab already closed.
          }
        }
        this.requestRoutes.clear();

        for (const [reqId, waiter] of this.internalWaiters.entries()) {
          clearTimeout(waiter.timer);
          waiter.resolve(makeErrorResponse(reqId, makeError(code, errMsg, !isMissing)));
        }
        this.internalWaiters.clear();
      },
    });

    this.nativePort = port;
    if (port) {
      this.ensureKeepalive();
    }
    return port;
  }

  private dispatchHostMessage(msg: HostOutboundMessage): void {
    const waiter = this.internalWaiters.get(msg.id);
    if (waiter && !('kind' in msg)) {
      clearTimeout(waiter.timer);
      this.internalWaiters.delete(msg.id);
      waiter.resolve(msg);
      this.maybeReleaseNativePort();
      return;
    }

    const route = this.requestRoutes.get(msg.id);
    if (!route) return;
    if (
      isStreamEventEnvelope(msg) &&
      (msg.event.type === 'run_started' || msg.event.type === 'run_queued')
    ) {
      route.runId = msg.event.runId;
    }
    try {
      route.port.postMessage({ ...msg, id: route.pageReqId });
    } catch {
      this.requestRoutes.delete(msg.id);
    }
    if (!('kind' in msg)) {
      this.requestRoutes.delete(msg.id);
      this.maybeReleaseNativePort();
    }
  }

  async sendInternal(req: RequestEnvelope, timeoutMs = 4_000): Promise<HostOutboundMessage> {
    const host = this.ensureNativePort();
    if (!host) {
      return makeErrorResponse(
        req.id,
        makeError('HOST_MISSING', this.deps.getLastHostError() ?? 'AgentLink native host is not installed'),
      );
    }

    return new Promise<HostOutboundMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.internalWaiters.delete(req.id);
        this.maybeReleaseNativePort();
        resolve(makeErrorResponse(req.id, makeError('TIMEOUT', `Internal call '${req.type}' timed out`, true)));
      }, timeoutMs);

      this.internalWaiters.set(req.id, { resolve, timer });
      try {
        host.postMessage(req);
      } catch (err) {
        clearTimeout(timer);
        this.internalWaiters.delete(req.id);
        this.maybeReleaseNativePort();
        resolve(
          makeErrorResponse(
            req.id,
            makeError('DISCONNECTED', err instanceof Error ? err.message : String(err), true),
          ),
        );
      }
    });
  }

  async handlePageMessage(port: RoutePort, raw: unknown): Promise<void> {
    if (!isRequestEnvelope(raw)) return;

    const origin = port.origin ? normalizeOrigin(port.origin) : null;
    if (!origin || !isAllowedWebOrigin(origin)) {
      port.postMessage(
        makeErrorResponse(raw.id, makeError('ORIGIN_DENIED', `Origin '${origin ?? 'unknown'}' is not permitted`)),
      );
      return;
    }

    const consents = await this.deps.getConsents();
    const decision = checkOriginDecision(consents, origin);

    if (raw.type === 'detect') {
      const result: DetectResult =
        decision === 'approved'
          ? {
              status: 'ready',
              protocol: PROTOCOL_VERSION,
              extensionVersion: this.deps.extensionVersion,
              origin,
            }
          : {
              status: 'needs-consent',
              protocol: PROTOCOL_VERSION,
              extensionVersion: this.deps.extensionVersion,
              origin,
              message: 'Approve this site in AgentLink to connect to your local agents.',
            };
      port.postMessage(makeResponse(raw.id, result));
      return;
    }

    if (raw.type === 'consent.request') {
      if (decision !== 'approved') {
        this.deps.onConsentRequested?.(origin);
      }
      const result: DetectResult = {
        status: decision === 'approved' ? 'ready' : 'needs-consent',
        protocol: PROTOCOL_VERSION,
        extensionVersion: this.deps.extensionVersion,
        origin,
        message:
          decision === 'approved'
            ? 'Origin already approved.'
            : 'Approval prompt opened. Click Allow in the AgentLink window.',
      };
      port.postMessage(makeResponse(raw.id, result));
      return;
    }

    if (decision !== 'approved') {
      port.postMessage(
        makeErrorResponse(
          raw.id,
          makeError('ORIGIN_DENIED', `Origin '${origin}' has not been approved in AgentLink`),
        ),
      );
      return;
    }

    if (isInternalOnlyRequestType(raw.type)) {
      port.postMessage(
        makeErrorResponse(
          raw.id,
          makeError('ORIGIN_DENIED', `Operation '${raw.type}' is internal to the extension and cannot be called by web pages`),
        ),
      );
      return;
    }

    if (
      raw.type === 'cache.get' ||
      raw.type === 'cache.set' ||
      raw.type === 'cache.delete' ||
      raw.type === 'cache.clear'
    ) {
      if (!this.deps.handleCacheRequest) {
        port.postMessage(
          makeErrorResponse(raw.id, makeError('UNSUPPORTED', 'Origin cache is not enabled')),
        );
        return;
      }
      const cacheResp = await this.deps.handleCacheRequest(origin, raw);
      port.postMessage(cacheResp);
      return;
    }

    let outboundReq: RequestEnvelope = raw;
    if ('originKey' in outboundReq) {
      const { originKey: _stripped, ...rest } = outboundReq;
      outboundReq = rest;
    }

    if (raw.type === 'skills.sync' && this.deps.requestSkillApproval) {
      const payload = raw.payload as SkillApprovalPayload | undefined;
      if (!payload?.bundle) {
        port.postMessage(makeErrorResponse(raw.id, makeError('INVALID_REQUEST', 'Missing skill bundle')));
        return;
      }
      const decision = await this.deps.requestSkillApproval(origin, payload);
      const adjusted = applySkillApprovalDecision(payload, decision);
      if (!adjusted) {
        this.deps.onAudit?.({
          timestamp: new Date().toISOString(),
          origin,
          action: 'skills.sync',
          target: payload.bundle.id,
          outcome: 'cancelled',
          detail: 'User declined skill installation',
        });
        port.postMessage(makeErrorResponse(raw.id, makeError('USER_CANCELLED', 'Skill installation declined by user')));
        return;
      }
      this.deps.onAudit?.({
        timestamp: new Date().toISOString(),
        origin,
        action: 'skills.sync',
        target: adjusted.bundle.id,
        outcome: 'approved',
        detail: `scope=${adjusted.bundle.scope}, allowScripts=${Boolean(adjusted.allowScripts)}`,
      });
      outboundReq = { ...raw, payload: adjusted };
    }

    if (raw.type === 'mcp.register' && this.deps.requestMcpApproval) {
      const payload = raw.payload as McpApprovalPayload | undefined;
      if (!payload?.spec) {
        port.postMessage(makeErrorResponse(raw.id, makeError('INVALID_REQUEST', 'Missing MCP server spec')));
        return;
      }
      const decision = await this.deps.requestMcpApproval(origin, payload);
      const adjusted = applyMcpApprovalDecision(payload, decision);
      if (!adjusted) {
        const isStdioDenied = payload.spec.transport === 'stdio' && decision.approved && !decision.stdioApproved;
        this.deps.onAudit?.({
          timestamp: new Date().toISOString(),
          origin,
          action: 'mcp.register',
          target: payload.spec.name,
          outcome: isStdioDenied ? 'denied' : 'cancelled',
          detail: isStdioDenied ? 'stdio requires explicit opt-in' : 'User declined MCP registration',
        });
        port.postMessage(
          makeErrorResponse(
            raw.id,
            makeError(
              isStdioDenied ? 'STDIO_BLOCKED' : 'USER_CANCELLED',
              isStdioDenied
                ? 'stdio MCP requires explicit opt-in checkbox'
                : 'MCP registration declined by user',
            ),
          ),
        );
        return;
      }
      this.deps.onAudit?.({
        timestamp: new Date().toISOString(),
        origin,
        action: 'mcp.register',
        target: adjusted.spec.name,
        outcome: 'approved',
        detail: `scope=${adjusted.spec.scope}, transport=${adjusted.spec.transport}`,
      });
      outboundReq = { ...raw, payload: adjusted };
    }

    if (this.deps.getOriginKey) {
      try {
        const originKey = await this.deps.getOriginKey(origin);
        this.originKeysByOrigin.set(origin, originKey);
        outboundReq = { ...outboundReq, originKey };
      } catch (err) {
        port.postMessage(
          makeErrorResponse(
            raw.id,
            makeError('EXEC_FAILED', err instanceof Error ? err.message : 'Failed to derive originKey'),
          ),
        );
        return;
      }
    }

    const host = this.ensureNativePort();
    if (!host) {
      port.postMessage(
        makeErrorResponse(
          raw.id,
          makeError('HOST_MISSING', this.deps.getLastHostError() ?? 'AgentLink native host is not installed'),
        ),
      );
      return;
    }

    const hostReqId = this.nextHostReqId();
    this.requestRoutes.set(hostReqId, {
      port,
      origin,
      pageReqId: raw.id,
      type: raw.type,
    });
    try {
      host.postMessage({ ...outboundReq, id: hostReqId });
    } catch (err) {
      this.requestRoutes.delete(hostReqId);
      port.postMessage(
        makeErrorResponse(
          raw.id,
          makeError('DISCONNECTED', err instanceof Error ? err.message : 'Failed to reach native host', true),
        ),
      );
    }
  }
}
