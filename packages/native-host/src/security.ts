import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AgentId, Scope, WorkspaceInfo } from '@web-agent-link/protocol';

export interface HostConfig {
  allowedWorkspaces: string[];
  allowUnsafeModes: boolean;
  allowStdioMcp: boolean;
  maxConcurrentRuns: number;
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
    maxConcurrentRuns: 2,
    runTimeoutMs: 5 * 60 * 1000,
    customAgents: [],
  };
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<HostConfig>;
      return {
        allowedWorkspaces:
          Array.isArray(raw.allowedWorkspaces) && raw.allowedWorkspaces.length
            ? raw.allowedWorkspaces
            : base.allowedWorkspaces,
        allowUnsafeModes: Boolean(raw.allowUnsafeModes),
        allowStdioMcp: Boolean(raw.allowStdioMcp),
        maxConcurrentRuns:
          typeof raw.maxConcurrentRuns === 'number' && raw.maxConcurrentRuns >= 1
            ? Math.min(8, Math.floor(raw.maxConcurrentRuns))
            : base.maxConcurrentRuns,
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
  return fs.realpathSync(path.resolve(targetPath));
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
