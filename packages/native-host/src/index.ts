export { encodeFrame, splitOutboundMessage, NativeFrameDecoder, writeNativeMessage } from './protocol.js';
export { NativeHostRouter, HOST_VERSION, type HostRouterOptions } from './router.js';
export {
  loadHostConfig,
  resolveAllowedWorkspace,
  resolveAllowedWorkspaceAsync,
  resolveSafeRealPathAsync,
  clearRealpathCache,
  listAllowedWorkspaces,
  isPathInsideRoot,
  assertNoSymlinkInSubpath,
  resolveAgentlinkHome,
  deriveSessionKey,
  ORIGIN_KEY_RE,
  SESSION_KEY_RE,
  LockfileStore,
} from './security.js';
export { SkillManager, SkillError } from './skills.js';
export { McpManager, McpError, buildAcpMcpServersPayload, buildJsonMcpConfigFromSpecs } from './mcp.js';
export { SessionStore, sweepStaleSessionDirs, DEFAULT_STALE_SESSION_MS } from './sessions.js';
export { RotatingLogger, redactLogText } from './logger.js';
export { runDoctorReport, formatDoctorReport } from './doctor.js';
export { spawnSafeProcess, killProcessTree } from './process.js';
export {
  BinaryCache,
  defaultBinaryCache,
  unwrapWindowsShim,
  unwrapWindowsShimAsync,
  findExecutableOnPath,
  findExecutableOnPathAsync,
  resolveAgentExecutable,
  resolveAgentExecutableAsync,
  probeVersion,
  probeVersionAsync,
} from './runtime/resolve-bin.js';
export { createBuiltinAdapters, createCustomAdapters } from './runtime/adapters.js';
export {
  KeystoreError,
  DEK_BYTE_LENGTH,
  createDefaultKeyProtector,
  decodeDekBase64,
  decodeWrappedKeyBase64,
  normalizeVaultOrigin,
  vaultLabelForOrigin,
  type KeyProtector,
} from './keystore.js';
