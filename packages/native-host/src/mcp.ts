import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { AgentId, CoreEngine, McpServerSpec } from '@web-agent-link/protocol';
import { getMcpConfigMeta, mergeMcpConfig, removeMcpFromConfig } from '@web-agent-link/core-engine';
import {
  LockfileStore,
  ORIGIN_KEY_RE,
  assertNoSymlinkInSubpath,
  resolveAllowedWorkspace,
  type HostConfig,
  type LockedMcpRecord,
} from './security.js';

export interface McpRegisterRequest {
  spec: McpServerSpec;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  stdioApproved?: boolean;
}

export interface McpRemoveRequest {
  name: string;
  scope?: 'session' | 'project' | 'global';
  agentId?: AgentId;
  sessionKey?: string;
}

export interface AcpMcpCapabilities {
  http?: boolean;
  sse?: boolean;
}

export interface AcpMcpServerPayload {
  name: string;
  /** Present on `http`/`sse` transports; omitted on ACP v1 `stdio` entries. */
  type?: 'http' | 'sse';
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface McpManagerOptions {
  engine: CoreEngine;
  lockfile: LockfileStore;
  config: HostConfig;
  homeDir?: string;
}

export class McpError extends Error {
  constructor(
    public readonly code: 'STDIO_BLOCKED' | 'INVALID_REQUEST' | 'PATH_REJECTED' | 'NOT_INSTALLED',
    message: string,
  ) {
    super(message);
    this.name = 'McpError';
  }
}

export function buildAcpMcpServersPayload(
  specs: McpServerSpec[],
  capabilities?: AcpMcpCapabilities,
): AcpMcpServerPayload[] {
  const out: AcpMcpServerPayload[] = [];
  for (const spec of specs) {
    if (spec.transport === 'stdio') {
      // ACP v1 stdio MCP entries omit the `type` field.
      out.push({
        name: spec.name,
        command: spec.command ?? '',
        args: spec.args ?? [],
        env: Object.entries(spec.env ?? {}).map(([name, value]) => ({ name, value })),
      });
      continue;
    }
    if (capabilities) {
      if (spec.transport === 'http' && !capabilities.http) continue;
      if (spec.transport === 'sse' && !capabilities.sse) continue;
    }
    out.push({
      name: spec.name,
      type: spec.transport,
      url: spec.url ?? '',
      headers: Object.entries(spec.headers ?? {}).map(([name, value]) => ({ name, value })),
    });
  }
  return out;
}

export function buildJsonMcpConfigFromSpecs(
  specs: McpServerSpec[],
  inlineConfig?: Record<string, unknown>,
): Record<string, unknown> {
  const mergedServers: Record<string, unknown> = {};
  for (const spec of specs) {
    if (spec.transport === 'stdio') {
      mergedServers[spec.name] = {
        command: spec.command ?? '',
        ...(spec.args?.length ? { args: spec.args } : {}),
        ...(spec.env ? { env: spec.env } : {}),
      };
    } else {
      mergedServers[spec.name] = {
        type: spec.transport,
        url: spec.url ?? '',
        ...(spec.headers ? { headers: spec.headers } : {}),
      };
    }
  }

  if (inlineConfig) {
    const inlineServers = inlineConfig.mcpServers;
    if (typeof inlineServers === 'object' && inlineServers !== null && !Array.isArray(inlineServers)) {
      Object.assign(mergedServers, inlineServers as Record<string, unknown>);
    }
    return { ...inlineConfig, mcpServers: mergedServers };
  }

  return { mcpServers: mergedServers };
}

function toRedactedRecord(
  spec: McpServerSpec,
  agentId: AgentId,
  targetPath?: string,
  sessionKey?: string,
): LockedMcpRecord {
  return {
    name: spec.name,
    scope: spec.scope,
    agentId,
    transport: spec.transport,
    ...(sessionKey ? { sessionKey } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(spec.url ? { url: spec.url } : {}),
    headerKeys: Object.keys(spec.headers ?? {}),
    envKeys: Object.keys(spec.env ?? {}),
    ...(spec.allowedTools?.length ? { allowedTools: spec.allowedTools } : {}),
    registeredAt: new Date().toISOString(),
  };
}

export class McpManager {
  private readonly homeDir: string;
  // Ephemeral session specs live strictly in memory (never written to disk configs).
  private readonly sessionSpecs = new Map<string, Map<string, McpServerSpec>>();

  constructor(private readonly opts: McpManagerOptions) {
    this.homeDir = opts.homeDir ?? os.homedir();
  }

  /**
   * Always returns redacted metadata only — never header values, tokens, or env secrets.
   */
  list(): LockedMcpRecord[] {
    return this.opts.lockfile.read().mcp;
  }

  getSessionSpecs(sessionId: string): McpServerSpec[] {
    const map = this.sessionSpecs.get(sessionId);
    return map ? Array.from(map.values()) : [];
  }

  getSessionAcpPayload(sessionId: string, capabilities?: AcpMcpCapabilities): AcpMcpServerPayload[] {
    return buildAcpMcpServersPayload(this.getSessionSpecs(sessionId), capabilities);
  }

  clearSession(sessionKey: string): void {
    this.sessionSpecs.delete(sessionKey);
    const lock = this.opts.lockfile.read();
    const before = lock.mcp.length;
    lock.mcp = lock.mcp.filter((m) => !(m.scope === 'session' && m.sessionKey === sessionKey));
    if (lock.mcp.length !== before) {
      this.opts.lockfile.write(lock);
    }
  }

  clearOrigin(originKey: string): void {
    if (!ORIGIN_KEY_RE.test(originKey)) return;
    const prefix = `${originKey}__`;
    for (const key of Array.from(this.sessionSpecs.keys())) {
      if (key.startsWith(prefix)) {
        this.sessionSpecs.delete(key);
      }
    }
    const lock = this.opts.lockfile.read();
    const before = lock.mcp.length;
    lock.mcp = lock.mcp.filter(
      (m) => !(m.scope === 'session' && m.sessionKey && m.sessionKey.startsWith(prefix)),
    );
    if (lock.mcp.length !== before) {
      this.opts.lockfile.write(lock);
    }
  }

  private resolveConfigTarget(
    spec: McpServerSpec,
    agentId: AgentId,
    cwd?: string,
  ): { root: string; filePath: string } {
    const meta = getMcpConfigMeta(agentId);
    if (spec.scope === 'project') {
      const workspace = resolveAllowedWorkspace(cwd, this.opts.config.allowedWorkspaces);
      return {
        root: workspace,
        filePath: path.join(workspace, ...meta.projectPath.split('/')),
      };
    }

    const relGlobal = meta.globalPath.replace(/^~[\\/]/, '');
    const root = path.resolve(this.homeDir);
    return {
      root,
      filePath: path.join(root, ...relGlobal.split('/')),
    };
  }

  register(req: McpRegisterRequest): { record: LockedMcpRecord; backupPath?: string } {
    if (!req?.spec) {
      throw new McpError('INVALID_REQUEST', 'Missing MCP server spec');
    }

    const validation = this.opts.engine.validateMcpSpec(req.spec);
    if (!validation.valid) {
      throw new McpError('INVALID_REQUEST', validation.errors.join('; '));
    }

    if (req.spec.transport === 'stdio') {
      if (!this.opts.config.allowStdioMcp || !req.stdioApproved) {
        throw new McpError(
          'STDIO_BLOCKED',
          'stdio MCP servers are blocked by default. Enable allowStdioMcp in local config and explicitly approve command/args.',
        );
      }
    }

    const agentId: AgentId = req.agentId ?? 'claude';

    // Preferred path: ephemeral in-session staging (zero permanent edits to user configs)
    if (req.spec.scope === 'session') {
      const sessionKey = req.sessionId || 'default';
      let bucket = this.sessionSpecs.get(sessionKey);
      if (!bucket) {
        bucket = new Map();
        this.sessionSpecs.set(sessionKey, bucket);
      }
      bucket.set(req.spec.name, req.spec);

      const record = toRedactedRecord(req.spec, agentId, undefined, sessionKey);
      const lock = this.opts.lockfile.read();
      lock.mcp = lock.mcp.filter(
        (m) => !(m.name === record.name && m.scope === 'session' && m.agentId === agentId && m.sessionKey === sessionKey),
      );
      lock.mcp.push(record);
      this.opts.lockfile.write(lock);
      return { record };
    }

    // Persistent native config write (with timestamped .bak backup)
    let root: string;
    let filePath: string;
    try {
      const target = this.resolveConfigTarget(req.spec, agentId, req.cwd);
      root = target.root;
      filePath = target.filePath;
      assertNoSymlinkInSubpath(filePath, root);
    } catch (err) {
      throw new McpError('PATH_REJECTED', err instanceof Error ? err.message : 'Invalid MCP config target path');
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    let existing: string | null = null;
    let backupPath: string | undefined;

    if (fs.existsSync(filePath)) {
      existing = fs.readFileSync(filePath, 'utf8');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      backupPath = `${filePath}.${stamp}.bak`;
      fs.writeFileSync(backupPath, existing, 'utf8');
    }

    const merged = mergeMcpConfig(existing, req.spec, agentId);
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, merged, 'utf8');
    fs.renameSync(tmp, filePath);

    const record = toRedactedRecord(req.spec, agentId, filePath);
    const lock = this.opts.lockfile.read();
    lock.mcp = lock.mcp.filter(
      (m) => !(m.name === record.name && m.scope === record.scope && m.agentId === record.agentId),
    );
    lock.mcp.push(record);
    this.opts.lockfile.write(lock);

    return { record, ...(backupPath ? { backupPath } : {}) };
  }

  remove(req: McpRemoveRequest): { removed: boolean; targetPath?: string } {
    const lock = this.opts.lockfile.read();
    const idx = lock.mcp.findIndex(
      (m) =>
        m.name === req.name &&
        (req.scope ? m.scope === req.scope : true) &&
        (req.agentId ? m.agentId === req.agentId : true) &&
        (req.sessionKey && m.scope === 'session' ? m.sessionKey === req.sessionKey : true),
    );
    if (idx === -1) {
      throw new McpError('NOT_INSTALLED', `MCP server '${req.name}' is not managed by AgentLink`);
    }

    const rec = lock.mcp[idx]!;
    if (rec.scope === 'session') {
      if (rec.sessionKey) {
        const bucket = this.sessionSpecs.get(rec.sessionKey);
        bucket?.delete(rec.name);
        if (bucket && bucket.size === 0) this.sessionSpecs.delete(rec.sessionKey);
      }
    } else if (rec.targetPath && fs.existsSync(rec.targetPath)) {
      const existing = fs.readFileSync(rec.targetPath, 'utf8');
      const updated = removeMcpFromConfig(existing, rec.name, rec.agentId);
      const tmp = `${rec.targetPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, updated, 'utf8');
      fs.renameSync(tmp, rec.targetPath);
    }

    lock.mcp.splice(idx, 1);
    this.opts.lockfile.write(lock);
    return { removed: true, ...(rec.targetPath ? { targetPath: rec.targetPath } : {}) };
  }
}
