import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ORIGIN_KEY_RE, type AgentId, type Scope, type WorkspaceInfo } from '@web-agent-link/protocol';

export { ORIGIN_KEY_RE };
export const SESSION_KEY_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function deriveSessionKey(originKey: string | undefined, sessionId: string): string {
  if (!SESSION_KEY_RE.test(sessionId)) {
    throw new Error(`Invalid sessionId '${sessionId}'`);
  }
  if (!originKey) return sessionId;
  if (!ORIGIN_KEY_RE.test(originKey)) {
    throw new Error(`Invalid originKey '${originKey}'`);
  }
  const combined = `${originKey}__${sessionId}`;
  if (!SESSION_KEY_RE.test(combined)) {
    throw new Error(`Derived sessionKey exceeds 128 characters`);
  }
  return combined;
}

export type SameCwdWritePolicy = 'queue' | 'reject';

export interface HostConfig {
  allowedWorkspaces: string[];
  allowUnsafeModes: boolean;
  allowStdioMcp: boolean;
  maxConcurrentRuns: number;
  maxConcurrentPerAgent?: number;
  maxQueuedRuns?: number;
  maxWarmWorkers?: number;
  workerIdleTtlMs?: number;
  enablePersistentWorkers?: boolean;
  enableAcpTransports?: boolean;
  enableCodexAppServer?: boolean;
  enableSharedCodexAppServer?: boolean;
  sameCwdWritePolicy?: SameCwdWritePolicy;
  deltaCoalesceMs?: number;
  runTimeoutMs: number;
  customAgents: Array<{
    id: string;
    label: string;
    command: string;
    argsTemplate: string[];
  }>;
}

export const AGENTLINK_HOME = path.join(os.homedir(), '.agentlink');
export const CONFIG_PATH = path.join(AGENTLINK_HOME, 'config.json');

export function resolveAgentlinkHome(): string {
  return process.env.AGENTLINK_HOME ? path.resolve(process.env.AGENTLINK_HOME) : AGENTLINK_HOME;
}

export function loadHostConfig(defaultCwd = process.cwd(), homeDir = resolveAgentlinkHome()): HostConfig {
  const cfgPath = path.join(homeDir, 'config.json');
  const base: HostConfig = {
    allowedWorkspaces: [defaultCwd],
    allowUnsafeModes: false,
    allowStdioMcp: false,
    maxConcurrentRuns: 4,
    maxConcurrentPerAgent: 2,
    maxQueuedRuns: 16,
    maxWarmWorkers: 4,
    workerIdleTtlMs: 300_000,
    enablePersistentWorkers: true,
    enableAcpTransports: true,
    enableCodexAppServer: true,
    enableSharedCodexAppServer: false,
    sameCwdWritePolicy: 'queue',
    deltaCoalesceMs: 16,
    runTimeoutMs: 5 * 60 * 1000,
    customAgents: [],
  };
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<HostConfig>;
      const maxConcurrentRuns =
        typeof raw.maxConcurrentRuns === 'number' && Number.isFinite(raw.maxConcurrentRuns) && raw.maxConcurrentRuns >= 1
          ? Math.min(16, Math.floor(raw.maxConcurrentRuns))
          : base.maxConcurrentRuns;
      const maxConcurrentPerAgent =
        typeof raw.maxConcurrentPerAgent === 'number' &&
        Number.isFinite(raw.maxConcurrentPerAgent) &&
        raw.maxConcurrentPerAgent >= 1
          ? Math.min(maxConcurrentRuns, Math.floor(raw.maxConcurrentPerAgent))
          : Math.min(2, maxConcurrentRuns);
      const maxQueuedRuns =
        typeof raw.maxQueuedRuns === 'number' && Number.isFinite(raw.maxQueuedRuns) && raw.maxQueuedRuns >= 0
          ? Math.min(64, Math.floor(raw.maxQueuedRuns))
          : base.maxQueuedRuns;
      const maxWarmWorkers =
        typeof raw.maxWarmWorkers === 'number' && Number.isFinite(raw.maxWarmWorkers) && raw.maxWarmWorkers >= 0
          ? Math.min(16, Math.floor(raw.maxWarmWorkers))
          : base.maxWarmWorkers;
      const workerIdleTtlMs =
        typeof raw.workerIdleTtlMs === 'number' && Number.isFinite(raw.workerIdleTtlMs) && raw.workerIdleTtlMs >= 0
          ? Math.floor(raw.workerIdleTtlMs)
          : base.workerIdleTtlMs;
      const enablePersistentWorkers =
        typeof raw.enablePersistentWorkers === 'boolean' ? raw.enablePersistentWorkers : base.enablePersistentWorkers;
      const enableAcpTransports =
        typeof raw.enableAcpTransports === 'boolean' ? raw.enableAcpTransports : base.enableAcpTransports;
      const enableCodexAppServer =
        typeof raw.enableCodexAppServer === 'boolean' ? raw.enableCodexAppServer : base.enableCodexAppServer;
      const enableSharedCodexAppServer =
        typeof raw.enableSharedCodexAppServer === 'boolean'
          ? raw.enableSharedCodexAppServer
          : base.enableSharedCodexAppServer;
      const sameCwdWritePolicy: SameCwdWritePolicy =
        raw.sameCwdWritePolicy === 'reject' ? 'reject' : 'queue';
      const deltaCoalesceMs =
        typeof raw.deltaCoalesceMs === 'number' && Number.isFinite(raw.deltaCoalesceMs)
          ? Math.max(0, Math.min(100, Math.floor(raw.deltaCoalesceMs)))
          : base.deltaCoalesceMs;

      return {
        allowedWorkspaces:
          Array.isArray(raw.allowedWorkspaces) && raw.allowedWorkspaces.length
            ? raw.allowedWorkspaces
            : base.allowedWorkspaces,
        allowUnsafeModes: Boolean(raw.allowUnsafeModes),
        allowStdioMcp: Boolean(raw.allowStdioMcp),
        maxConcurrentRuns,
        maxConcurrentPerAgent,
        maxQueuedRuns,
        maxWarmWorkers,
        workerIdleTtlMs,
        enablePersistentWorkers,
        enableAcpTransports,
        enableCodexAppServer,
        enableSharedCodexAppServer,
        sameCwdWritePolicy,
        deltaCoalesceMs,
        runTimeoutMs:
          typeof raw.runTimeoutMs === 'number' && raw.runTimeoutMs >= 1000
            ? raw.runTimeoutMs
            : base.runTimeoutMs,
        customAgents: Array.isArray(raw.customAgents) ? raw.customAgents : [],
      };
    }
  } catch {
    // Fall back to safe defaults on malformed config file.
  }
  return base;
}

export function resolveSafeRealPath(targetPath: string): string {
  return fs.realpathSync.native(path.resolve(targetPath));
}

const REALPATH_CACHE_TTL_MS = 15_000;
const MAX_REALPATH_CACHE_ENTRIES = 256;
const realpathCache = new Map<string, { real: string; expiresAt: number }>();

export function clearRealpathCache(): void {
  realpathCache.clear();
}

export async function resolveSafeRealPathAsync(targetPath: string): Promise<string> {
  const abs = path.resolve(targetPath);
  const now = Date.now();
  const cached = realpathCache.get(abs);
  if (cached && cached.expiresAt > now) {
    return cached.real;
  }
  try {
    const real = await fs.promises.realpath(abs);
    if (realpathCache.size >= MAX_REALPATH_CACHE_ENTRIES && !realpathCache.has(abs)) {
      const oldestKey = realpathCache.keys().next().value;
      if (oldestKey !== undefined) realpathCache.delete(oldestKey);
    }
    realpathCache.set(abs, { real, expiresAt: now + REALPATH_CACHE_TTL_MS });
    return real;
  } catch (err) {
    realpathCache.delete(abs);
    throw err;
  }
}

export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, candidatePath);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verifies no existing path component between rootPath and targetPath is a symlink/junction.
 */
export function assertNoSymlinkInSubpath(targetPath: string, rootPath: string): void {
  const absRoot = path.resolve(rootPath);
  const absTarget = path.resolve(targetPath);
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path '${targetPath}' escapes root '${rootPath}'`);
  }

  let current = absRoot;
  if (fs.existsSync(current)) {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Root path '${current}' must not be a symlink`);
    }
  }

  const parts = rel ? rel.split(path.sep).filter(Boolean) : [];
  for (const part of parts) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) {
      break;
    }
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction path component '${current}'`);
    }
  }
}

export function resolveAllowedWorkspace(
  requestedCwd: string | undefined,
  allowedRoots: string[],
): string {
  const realRoots: string[] = [];
  for (const r of allowedRoots) {
    try {
      realRoots.push(resolveSafeRealPath(r));
    } catch {
      // Skip non-existent configured roots.
    }
  }
  if (!realRoots.length) {
    throw new Error('No valid allowlisted workspaces exist');
  }
  if (!requestedCwd) {
    return realRoots[0]!;
  }
  const realCandidate = resolveSafeRealPath(requestedCwd);
  const matched = realRoots.some((root) => isPathInsideRoot(realCandidate, root));
  if (!matched) {
    throw new Error(`Requested cwd '${requestedCwd}' is outside allowlisted workspaces`);
  }
  return realCandidate;
}

export async function resolveAllowedWorkspaceAsync(
  requestedCwd: string | undefined,
  allowedRoots: string[],
): Promise<string> {
  const settled = await Promise.allSettled(allowedRoots.map((r) => resolveSafeRealPathAsync(r)));
  const realRoots: string[] = [];
  for (const res of settled) {
    if (res.status === 'fulfilled') {
      realRoots.push(res.value);
    }
  }
  if (!realRoots.length) {
    throw new Error('No valid allowlisted workspaces exist');
  }
  if (!requestedCwd) {
    return realRoots[0]!;
  }
  const realCandidate = await resolveSafeRealPathAsync(requestedCwd);
  const matched = realRoots.some((root) => isPathInsideRoot(realCandidate, root));
  if (!matched) {
    throw new Error(`Requested cwd '${requestedCwd}' is outside allowlisted workspaces`);
  }
  return realCandidate;
}

export function listAllowedWorkspaces(allowedRoots: string[]): WorkspaceInfo[] {
  const out: WorkspaceInfo[] = [];
  const seen = new Set<string>();
  for (const root of allowedRoots) {
    try {
      const real = resolveSafeRealPath(root);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: Buffer.from(key).toString('base64url').slice(0, 16),
        path: real,
        label: path.basename(real) || real,
      });
    } catch {
      // Ignore missing paths.
    }
  }
  return out;
}

export interface LockedSkillRecord {
  id: string;
  version: string;
  scope: Scope;
  agentId: AgentId;
  targetPath: string;
  sha256: string;
  sessionId?: string;
  quarantinedFiles: string[];
  installedAt: string;
}

export interface LockedMcpRecord {
  name: string;
  scope: Scope;
  agentId: AgentId;
  transport: 'http' | 'sse' | 'stdio';
  sessionKey?: string;
  targetPath?: string;
  url?: string;
  headerKeys: string[];
  envKeys: string[];
  allowedTools?: string[];
  registeredAt: string;
}

export interface LockfileData {
  version: 1;
  skills: LockedSkillRecord[];
  mcp: LockedMcpRecord[];
}

export class LockfileStore {
  readonly filePath: string;

  constructor(agentlinkHome = resolveAgentlinkHome()) {
    this.filePath = path.join(agentlinkHome, 'lock.json');
  }

  read(): LockfileData {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<LockfileData>;
        return {
          version: 1,
          skills: Array.isArray(parsed.skills) ? parsed.skills : [],
          mcp: Array.isArray(parsed.mcp) ? parsed.mcp : [],
        };
      }
    } catch {
      // Fall back to empty lockfile if corrupted.
    }
    return { version: 1, skills: [], mcp: [] };
  }

  write(data: LockfileData): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }
}
