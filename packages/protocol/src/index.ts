import type {
  ClaudeMcpServerStatus,
  ClaudePermissionDenial,
  ClaudeRunOptions,
  ClaudeUsageMetrics,
} from './claude.js';
import type { CodexRunOptions } from './codex.js';
import type { CopilotRunOptions } from './copilot.js';
import type { OpenCodeRunOptions } from './opencode.js';
import type { GeminiRunOptions } from './gemini.js';
import type { AgyRunOptions } from './agy.js';
import type { CursorRunOptions } from './cursor.js';
import type { KiroRunOptions } from './kiro.js';
import type { GrokRunOptions } from './grok.js';

export const PROTOCOL_VERSION = 'v1' as const;
export const NATIVE_HOST_NAME = 'dev.agentlink.host' as const;
export const WINDOW_CHANNEL = 'agentlink.v1' as const;
export const CHUNK_THRESHOLD_BYTES = 768 * 1024; // Safe margin below Chromium's 1 MB host->extension cap
export const MAX_INBOUND_FRAME_BYTES = 64 * 1024 * 1024; // 64 MiB extension->host cap
export const MAX_PROMPT_BYTES = 256 * 1024; // 256 KiB

export type PermissionMode = 'read-only' | 'default' | 'workspace-write';
export type AgentId = 'claude' | 'codex' | 'copilot' | 'gemini' | 'opencode' | 'custom' | (string & {});
export type Scope = 'session' | 'project' | 'global';

export type ErrorCode =
  | 'NOT_INSTALLED'
  | 'HOST_MISSING'
  | 'ORIGIN_DENIED'
  | 'USER_CANCELLED'
  | 'PATH_REJECTED'
  | 'STDIO_BLOCKED'
  | 'DIGEST_MISMATCH'
  | 'SIZE_LIMIT'
  | 'INVALID_REQUEST'
  | 'UNKNOWN_OP'
  | 'CONCURRENCY_LIMIT'
  | 'EXEC_FAILED'
  | 'TIMEOUT'
  | 'PROTOCOL_MISMATCH'
  | 'DISCONNECTED'
  | 'UNSUPPORTED'
  | 'KEYSTORE_UNAVAILABLE';

export interface ProtocolError {
  code: ErrorCode;
  message: string;
  retryable?: boolean;
}

export type RequestType =
  | 'detect'
  | 'consent.request'
  | 'ping'
  | 'health'
  | 'agents.list'
  | 'workspaces.list'
  | 'skills.list'
  | 'skills.sync'
  | 'skills.remove'
  | 'mcp.list'
  | 'mcp.register'
  | 'mcp.remove'
  | 'chat.stream'
  | 'run.cancel'
  | 'session.warm'
  | 'session.close'
  | 'cache.get'
  | 'cache.set'
  | 'cache.delete'
  | 'cache.clear'
  | 'vault.wrapKey'
  | 'vault.unwrapKey'
  | 'origin.revoke';

export const INTERNAL_ONLY_REQUEST_TYPES: ReadonlySet<RequestType> = new Set<RequestType>([
  'vault.wrapKey',
  'vault.unwrapKey',
  'origin.revoke',
]);

export const ORIGIN_KEY_RE = /^o_[0-9a-f]{16}$/;

export function isInternalOnlyRequestType(type: RequestType): boolean {
  return INTERNAL_ONLY_REQUEST_TYPES.has(type);
}

export interface RequestEnvelope<T = unknown> {
  id: string;
  protocol: typeof PROTOCOL_VERSION;
  type: RequestType;
  payload?: T;
  /** Internal verified origin partition key attached exclusively by BridgeRouter. */
  originKey?: string;
}

export interface OriginRevokeRequest {
  originKey: string;
}

export interface ResponseEnvelope<T = unknown> {
  id: string;
  ok: boolean;
  data?: T;
  error?: ProtocolError;
}

export interface StreamEventEnvelope {
  id: string;
  kind: 'event';
  event: AgentStreamEvent;
}

export interface ChunkEnvelope {
  id: string;
  kind: 'chunk';
  seq: number;
  total: number;
  chunk: string;
  isFinal: boolean;
}

export type HostOutboundMessage = ResponseEnvelope | StreamEventEnvelope | ChunkEnvelope;

export interface WindowMessage<T = unknown> {
  channel: typeof WINDOW_CHANNEL;
  direction: 'page-to-ext' | 'ext-to-page';
  protocol: typeof PROTOCOL_VERSION;
  message: T;
}

export interface PortInitMessage {
  channel: typeof WINDOW_CHANNEL;
  direction: 'port-init';
  protocol: typeof PROTOCOL_VERSION;
}

export interface AgentCapabilities {
  acp: boolean;
  skills: boolean;
  mcp: boolean;
  resume: boolean;
  streamingJson: boolean;
}

export interface AgentInfo {
  id: AgentId;
  label: string;
  executable: string;
  version: string | null;
  available: boolean;
  capabilities: AgentCapabilities;
  permissionModes: PermissionMode[];
}

export interface WorkspaceInfo {
  id: string;
  path: string;
  label: string;
}

export interface HealthInfo {
  ok: boolean;
  protocol: typeof PROTOCOL_VERSION;
  version: string;
  platform: string;
  arch: string;
  engine: 'ts' | 'wasm';
  activeRuns: number;
  queuedRuns?: number;
  warmWorkers?: number;
  maxConcurrentRuns?: number;
  maxWarmWorkers?: number;
}

export type DetectStatus = 'ready' | 'needs-consent' | 'no-host' | 'no-extension' | 'protocol-mismatch';

export interface DetectResult {
  status: DetectStatus;
  protocol?: typeof PROTOCOL_VERSION;
  extensionVersion?: string;
  hostVersion?: string;
  origin?: string;
  message?: string;
}

export interface ChatContext {
  panel?: string;
  symbols?: string[];
  note?: string;
  data?: Record<string, unknown>;
}

export interface ChatRequest {
  agentId: AgentId;
  prompt: string;
  sessionId?: string;
  cwd?: string;
  isolateWorktree?: boolean;
  model?: string;
  permissionMode?: PermissionMode;
  skillIds?: string[];
  mcpNames?: string[];
  context?: ChatContext;
  claude?: ClaudeRunOptions;
  codex?: CodexRunOptions;
  copilot?: CopilotRunOptions;
  opencode?: OpenCodeRunOptions;
  gemini?: GeminiRunOptions;
  agy?: AgyRunOptions;
  cursor?: CursorRunOptions;
  kiro?: KiroRunOptions;
  grok?: GrokRunOptions;
}

export interface CancelRequest {
  runId?: string;
  requestId?: string;
}

export type WorkerTransportType = 'stream-json' | 'acp' | 'app-server' | 'none';

export interface SessionWarmRequest {
  agentId: AgentId;
  cwd?: string;
  isolateWorktree?: boolean;
  model?: string;
  sessionId?: string;
  permissionMode?: PermissionMode;
  claude?: ClaudeRunOptions;
  codex?: CodexRunOptions;
  copilot?: CopilotRunOptions;
  opencode?: OpenCodeRunOptions;
  gemini?: GeminiRunOptions;
  cursor?: CursorRunOptions;
  kiro?: KiroRunOptions;
  grok?: GrokRunOptions;
}

export interface SessionWarmResult {
  warmed: boolean;
  sessionId: string;
  transport: WorkerTransportType;
}

export interface SessionCloseRequest {
  sessionId: string;
}

export interface SessionCloseResult {
  closed: boolean;
  sessionId: string;
}

export interface CacheGetRequest {
  key: string;
}

export interface CacheGetResult {
  found: boolean;
  value?: unknown;
  expiresAt?: number;
  secret?: boolean;
}

export interface CacheSetRequest {
  key: string;
  value: unknown;
  ttlMs?: number;
  secret?: boolean;
}

export interface CacheDeleteRequest {
  key: string;
}

export interface VaultWrapKeyRequest {
  origin: string;
  keyBase64: string;
}

export interface VaultWrapKeyResult {
  wrappedKeyBase64: string;
}

export interface VaultUnwrapKeyRequest {
  origin: string;
  wrappedKeyBase64: string;
}

export interface VaultUnwrapKeyResult {
  keyBase64: string;
}

export type AgentStreamEvent =
  | {
      type: 'run_queued';
      runId: string;
      sessionId: string;
      position: number;
      reason: 'global_limit' | 'agent_limit' | 'cwd_write_lock';
    }
  | { type: 'run_started'; runId: string; agentId: AgentId; sessionId: string }
  | {
      type: 'init';
      model?: string;
      tools?: string[];
      mcpServers?: ClaudeMcpServerStatus[];
      slashCommands?: string[];
      skills?: string[];
      agents?: string[];
      permissionMode?: string;
    }
  | { type: 'session'; sessionId: string; agentSessionId: string }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'tool_use'; name: string; toolUseId?: string; summary?: string; input?: unknown }
  | { type: 'tool_result'; name: string; toolUseId?: string; ok: boolean; summary?: string; output?: string }
  | { type: 'permission_request'; requestId: string; tool: string; summary: string }
  | {
      type: 'result_meta';
      totalCostUsd?: number;
      numTurns?: number;
      usage?: ClaudeUsageMetrics;
      stopReason?: string;
      isError?: boolean;
      structuredOutput?: unknown;
      permissionDenials?: ClaudePermissionDenial[];
    }
  | { type: 'stderr'; text: string }
  | { type: 'done'; exitCode: number; durationMs: number; sessionId: string }
  | { type: 'error'; code: ErrorCode; message: string };

export interface SkillFile {
  path: string;
  contentBase64: string;
  mime: string;
}

export interface WasmToolPermissions {
  filesystem: string[];
  network: string[];
  env: string[];
  maxMemoryMb: number;
  maxTimeoutMs: number;
}

export interface WasmToolManifest {
  name: string;
  entry: string;
  sha256: string;
  permissions: WasmToolPermissions;
}

export interface SkillBundle {
  id: string;
  version: string;
  scope: Scope;
  files: SkillFile[];
  wasmTools: WasmToolManifest[];
  sha256: string;
  signature?: string;
}

export interface McpServerSpec {
  name: string;
  transport: 'http' | 'sse' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  scope: Exclude<Scope, 'project'> | Scope;
  allowedTools?: string[];
}

export interface RiskFinding {
  severity: 'info' | 'warning' | 'high';
  file?: string;
  reason: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  findings: RiskFinding[];
}

export interface CompiledMcpConfig {
  agentId: AgentId;
  format: 'json' | 'toml';
  rootKey: string;
  projectPath: string;
  globalPath: string;
  content: string;
}

export interface CoreEngine {
  readonly kind: 'ts' | 'wasm';
  validateSkillBundle(bundle: SkillBundle): Promise<ValidationResult>;
  computeBundleDigest(files: SkillFile[]): Promise<string>;
  scanBundleSafety(bundle: SkillBundle): RiskFinding[];
  validateMcpSpec(spec: McpServerSpec): ValidationResult;
  compileMcpForAgent(spec: McpServerSpec, agentId: AgentId): CompiledMcpConfig;
  verifySignature(digest: string, signature: string, publicKeyHex: string): Promise<boolean>;
}

const VALID_REQUEST_TYPES = new Set<string>([
  'detect',
  'consent.request',
  'ping',
  'health',
  'agents.list',
  'workspaces.list',
  'skills.list',
  'skills.sync',
  'skills.remove',
  'mcp.list',
  'mcp.register',
  'mcp.remove',
  'chat.stream',
  'run.cancel',
  'session.warm',
  'session.close',
  'cache.get',
  'cache.set',
  'cache.delete',
  'cache.clear',
  'vault.wrapKey',
  'vault.unwrapKey',
  'origin.revoke',
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRequestEnvelope(value: unknown): value is RequestEnvelope {
  if (!isRecord(value)) return false;
  if (value.originKey !== undefined && (typeof value.originKey !== 'string' || !ORIGIN_KEY_RE.test(value.originKey))) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    value.id.length <= 128 &&
    value.protocol === PROTOCOL_VERSION &&
    typeof value.type === 'string' &&
    VALID_REQUEST_TYPES.has(value.type)
  );
}

export function isChunkEnvelope(value: unknown): value is ChunkEnvelope {
  if (!isRecord(value)) return false;
  return (
    value.kind === 'chunk' &&
    typeof value.id === 'string' &&
    typeof value.seq === 'number' &&
    Number.isInteger(value.seq) &&
    value.seq >= 0 &&
    typeof value.total === 'number' &&
    Number.isInteger(value.total) &&
    value.total >= 1 &&
    value.seq < value.total &&
    typeof value.chunk === 'string' &&
    typeof value.isFinal === 'boolean'
  );
}

export function isStreamEventEnvelope(value: unknown): value is StreamEventEnvelope {
  if (!isRecord(value)) return false;
  return value.kind === 'event' && typeof value.id === 'string' && isRecord(value.event) && typeof value.event.type === 'string';
}

export function isResponseEnvelope(value: unknown): value is ResponseEnvelope {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && typeof value.ok === 'boolean' && value.kind === undefined;
}

export function isWindowMessage(
  value: unknown,
  direction?: 'page-to-ext' | 'ext-to-page',
): value is WindowMessage {
  if (!isRecord(value)) return false;
  if (value.channel !== WINDOW_CHANNEL || value.protocol !== PROTOCOL_VERSION) return false;
  if (direction && value.direction !== direction) return false;
  return value.direction === 'page-to-ext' || value.direction === 'ext-to-page';
}

export function isPortInitMessage(value: unknown): value is PortInitMessage {
  if (!isRecord(value)) return false;
  return (
    value.channel === WINDOW_CHANNEL &&
    value.protocol === PROTOCOL_VERSION &&
    value.direction === 'port-init'
  );
}

export function makeError(code: ErrorCode, message: string, retryable = false): ProtocolError {
  return { code, message, retryable };
}

export function makeResponse<T>(id: string, data: T): ResponseEnvelope<T> {
  return { id, ok: true, data };
}

export function makeErrorResponse(id: string, error: ProtocolError): ResponseEnvelope {
  return { id, ok: false, error };
}

export function makeRequest<T>(id: string, type: RequestType, payload?: T): RequestEnvelope<T> {
  return payload === undefined
    ? { id, protocol: PROTOCOL_VERSION, type }
    : { id, protocol: PROTOCOL_VERSION, type, payload };
}

export * from './claude.js';
export * from './codex.js';
export * from './copilot.js';
export * from './opencode.js';
export * from './gemini.js';
export * from './agy.js';
export * from './cursor.js';
export * from './kiro.js';
export * from './grok.js';
export * from './schemas.js';
