import type {
  AgentId,
  CompiledMcpConfig,
  McpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from './skill.js';

const ENV_PLACEHOLDER_RE = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const EMBEDDED_ENV_PLACEHOLDER_RE = /\$\{env:[A-Za-z_][A-Za-z0-9_]*\}/g;
const BEARER_HEADER_RE = /^Bearer\s+(.+)$/i;

export function isEnvPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (ENV_PLACEHOLDER_RE.test(trimmed)) return true;
  const bearer = trimmed.match(BEARER_HEADER_RE);
  if (bearer?.[1] && ENV_PLACEHOLDER_RE.test(bearer[1].trim())) return true;
  return false;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function validateMcpSpec(spec: McpServerSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid MCP server name '${spec.name}'`);
  }

  if (spec.transport === 'stdio') {
    findings.push({
      severity: 'high',
      reason: 'stdio MCP executes a local command and is blocked by default',
    });
    if (!spec.command || spec.command.trim().length === 0) {
      errors.push('stdio MCP requires a non-empty command');
    }
  } else if (spec.transport === 'http' || spec.transport === 'sse') {
    if (!spec.url) {
      errors.push(`${spec.transport} MCP requires a URL`);
    } else {
      try {
        const parsed = new URL(spec.url);
        const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
          errors.push(`MCP URL must use https:// (or loopback http://): ${spec.url}`);
        }
      } catch {
        errors.push(`Invalid MCP URL: ${spec.url}`);
      }
    }
  } else {
    errors.push(`Unsupported MCP transport '${String(spec.transport)}'`);
  }

  if (spec.headers) {
    for (const [headerName, headerVal] of Object.entries(spec.headers)) {
      const lower = headerName.toLowerCase();
      const isAuthHeader = lower === 'authorization' || lower === 'x-api-key' || lower.endsWith('token');
      if (isAuthHeader && !isEnvPlaceholder(headerVal)) {
        findings.push({
          severity: 'high',
          reason: `Header '${headerName}' appears to embed a raw secret; prefer \${env:VAR} placeholder syntax`,
        });
      } else if (isEnvPlaceholder(headerVal)) {
        findings.push({
          severity: 'info',
          reason: `Header '${headerName}' uses safe env placeholder reference`,
        });
      }
    }
  }

  if (spec.env) {
    for (const [envKey, envVal] of Object.entries(spec.env)) {
      if (envVal && !EMBEDDED_ENV_PLACEHOLDER_RE.test(envVal)) {
        findings.push({
          severity: 'warning',
          reason: `Env entry '${envKey}' contains a literal value; prefer \${env:VAR} placeholder syntax`,
        });
      }
      EMBEDDED_ENV_PLACEHOLDER_RE.lastIndex = 0;
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

function buildJsonServerEntry(spec: McpServerSpec, agentId: AgentId): Record<string, unknown> {
  if (agentId === 'opencode') {
    if (spec.transport === 'stdio') {
      return {
        type: 'local',
        command: [spec.command ?? '', ...(spec.args ?? [])],
        ...(spec.env ? { environment: spec.env } : {}),
      };
    }
    return {
      type: 'remote',
      url: spec.url ?? '',
      ...(spec.headers ? { headers: spec.headers } : {}),
    };
  }

  if (spec.transport === 'stdio') {
    return {
      command: spec.command ?? '',
      ...(spec.args?.length ? { args: spec.args } : {}),
      ...(spec.env ? { env: spec.env } : {}),
    };
  }

  return {
    type: spec.transport,
    url: spec.url ?? '',
    ...(spec.headers ? { headers: spec.headers } : {}),
  };
}

function buildCodexTomlSection(spec: McpServerSpec): string {
  const lines = [`[mcp_servers.${tomlKey(spec.name)}]`];
  if (spec.transport === 'stdio') {
    lines.push(`command = ${tomlString(spec.command ?? '')}`);
    if (spec.args?.length) {
      lines.push(`args = [${spec.args.map(tomlString).join(', ')}]`);
    }
    if (spec.env && Object.keys(spec.env).length > 0) {
      lines.push('');
      lines.push(`[mcp_servers.${tomlKey(spec.name)}.env]`);
      for (const [k, v] of Object.entries(spec.env)) {
        lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
  } else {
    lines.push(`url = ${tomlString(spec.url ?? '')}`);
    if (spec.headers && Object.keys(spec.headers).length > 0) {
      lines.push('');
      lines.push(`[mcp_servers.${tomlKey(spec.name)}.http_headers]`);
      for (const [k, v] of Object.entries(spec.headers)) {
        lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

export function getMcpConfigMeta(agentId: AgentId): {
  format: 'json' | 'toml';
  rootKey: string;
  projectPath: string;
  globalPath: string;
} {
  if (agentId === 'codex') {
    return {
      format: 'toml',
      rootKey: 'mcp_servers',
      projectPath: '.codex/config.toml',
      globalPath: '~/.codex/config.toml',
    };
  }
  if (agentId === 'opencode') {
    return {
      format: 'json',
      rootKey: 'mcp',
      projectPath: 'opencode.json',
      globalPath: '~/.config/opencode/opencode.json',
    };
  }
  if (agentId === 'gemini') {
    return {
      format: 'json',
      rootKey: 'mcpServers',
      projectPath: '.gemini/settings.json',
      globalPath: '~/.gemini/settings.json',
    };
  }
  if (agentId === 'copilot') {
    return {
      format: 'json',
      rootKey: 'mcpServers',
      projectPath: '.copilot/mcp-config.json',
      globalPath: '~/.copilot/mcp-config.json',
    };
  }
  return {
    format: 'json',
    rootKey: 'mcpServers',
    projectPath: '.mcp.json',
    globalPath: '~/.claude.json',
  };
}

export function compileMcpForAgent(spec: McpServerSpec, agentId: AgentId): CompiledMcpConfig {
  const meta = getMcpConfigMeta(agentId);
  if (meta.format === 'toml') {
    return {
      agentId,
      ...meta,
      content: buildCodexTomlSection(spec),
    };
  }

  const entry = buildJsonServerEntry(spec, agentId);
  return {
    agentId,
    ...meta,
    content: JSON.stringify({ [meta.rootKey]: { [spec.name]: entry } }, null, 2),
  };
}

function stripTomlServerSection(existingToml: string, serverName: string): string {
  const key = tomlKey(serverName);
  const headerRe = new RegExp(`^\\[mcp_servers\\.${escapeRegExp(key)}(?:\\.[^\\]]+)?\\]\\s*$`);
  const anySectionRe = /^\[[^\]]+\]\s*$/;

  const lines = existingToml.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let skipping = false;

  for (const line of lines) {
    if (headerRe.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anySectionRe.test(line)) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * Non-destructively merges an McpServerSpec into an agent's existing JSON or TOML config,
 * preserving all unrelated keys/sections.
 */
export function mergeMcpConfig(
  existingContent: string | null | undefined,
  spec: McpServerSpec,
  agentId: AgentId,
): string {
  const meta = getMcpConfigMeta(agentId);
  if (meta.format === 'toml') {
    const base = existingContent ? stripTomlServerSection(existingContent, spec.name) : '';
    const section = buildCodexTomlSection(spec);
    return base ? `${base}\n\n${section}` : section;
  }

  let doc: Record<string, unknown> = {};
  if (existingContent && existingContent.trim().length > 0) {
    const parsed = JSON.parse(existingContent) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`Existing ${meta.projectPath} is not a JSON object`);
    }
    doc = parsed as Record<string, unknown>;
  }

  const existingRoot = doc[meta.rootKey];
  const rootObj: Record<string, unknown> =
    typeof existingRoot === 'object' && existingRoot !== null && !Array.isArray(existingRoot)
      ? { ...(existingRoot as Record<string, unknown>) }
      : {};

  rootObj[spec.name] = buildJsonServerEntry(spec, agentId);
  doc[meta.rootKey] = rootObj;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Non-destructively removes a single named MCP server from an agent's existing config,
 * preserving all unrelated keys/sections.
 */
export function removeMcpFromConfig(
  existingContent: string,
  serverName: string,
  agentId: AgentId,
): string {
  const meta = getMcpConfigMeta(agentId);
  if (meta.format === 'toml') {
    const stripped = stripTomlServerSection(existingContent, serverName);
    return stripped ? `${stripped}\n` : '';
  }

  const parsed = JSON.parse(existingContent) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Existing ${meta.projectPath} is not a JSON object`);
  }
  const doc = parsed as Record<string, unknown>;
  const existingRoot = doc[meta.rootKey];
  if (typeof existingRoot === 'object' && existingRoot !== null && !Array.isArray(existingRoot)) {
    const rootObj = { ...(existingRoot as Record<string, unknown>) };
    delete rootObj[serverName];
    doc[meta.rootKey] = rootObj;
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}
