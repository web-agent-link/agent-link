import type {
  OpenCodeConfigScope,
  OpenCodeConfigSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { compileOpenCodeMcpEntry, validateOpenCodeMcpSpec } from './mcp.js';
import { scanOpenCodePermissions, scanOpenCodePlugins } from './sanitize.js';

export const OPENCODE_CONFIG_PATHS: Record<OpenCodeConfigScope, string> = {
  project: 'opencode.jsonc',
  local: '.opencode/opencode.jsonc',
  global: '~/.config/opencode/opencode.jsonc',
};

export function getOpenCodeConfigPath(scope: OpenCodeConfigScope = 'project'): string {
  return OPENCODE_CONFIG_PATHS[scope];
}

/**
 * Strips `//` line comments, `/* ... *\/` block comments, and trailing commas
 * outside of JSON string literals so JSONC configs parse cleanly.
 */
export function stripJsoncComments(raw: string): string {
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function validateOpenCodeConfig(spec: OpenCodeConfigSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (spec.permissions) {
    for (const rule of spec.permissions) {
      if (!rule.action?.trim() || !rule.resource?.trim()) {
        errors.push('OpenCode permission rule requires non-empty action and resource');
      }
      if (rule.effect !== 'allow' && rule.effect !== 'deny' && rule.effect !== 'ask') {
        errors.push(`Invalid OpenCode permission effect '${String(rule.effect)}'`);
      }
    }
    findings.push(...scanOpenCodePermissions(spec.permissions));
  }

  if (spec.plugins) {
    findings.push(...scanOpenCodePlugins(spec.plugins));
  }

  if (spec.mcpServers) {
    for (const server of spec.mcpServers) {
      const res = validateOpenCodeMcpSpec(server);
      errors.push(...res.errors);
      findings.push(...res.findings);
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileOpenCodeConfig(spec: OpenCodeConfigSpec): string {
  return mergeOpenCodeConfig(null, spec);
}

/**
 * Non-destructively merges an `OpenCodeConfigSpec` into an existing JSON/JSONC
 * `opencode.jsonc` document using the modern `mcp.servers.<name>` layout.
 */
export function mergeOpenCodeConfig(
  existingJsonc: string | null | undefined,
  patch: OpenCodeConfigSpec,
): string {
  let doc: Record<string, unknown> = {};
  if (existingJsonc && existingJsonc.trim().length > 0) {
    const parsed = JSON.parse(stripJsoncComments(existingJsonc)) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing OpenCode config is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }

  if (patch.extra) Object.assign(doc, patch.extra);
  if (patch.$schema !== undefined) doc.$schema = patch.$schema;
  if (patch.model !== undefined) doc.model = patch.model;

  if (patch.instructions) {
    const prev = Array.isArray(doc.instructions) ? (doc.instructions as string[]) : [];
    doc.instructions = Array.from(new Set([...prev, ...patch.instructions.map((s) => s.trim()).filter(Boolean)]));
  }
  if (patch.permissions) {
    doc.permissions = patch.permissions;
  }
  if (patch.plugins) {
    doc.plugins = patch.plugins;
  }
  if (patch.agents) {
    const prev =
      typeof doc.agents === 'object' && doc.agents !== null && !Array.isArray(doc.agents)
        ? (doc.agents as Record<string, unknown>)
        : {};
    doc.agents = { ...prev, ...patch.agents };
  }
  if (patch.commands) {
    const prev =
      typeof doc.commands === 'object' && doc.commands !== null && !Array.isArray(doc.commands)
        ? (doc.commands as Record<string, unknown>)
        : {};
    doc.commands = { ...prev, ...patch.commands };
  }
  if (patch.mcpServers?.length) {
    const prevMcp =
      typeof doc.mcp === 'object' && doc.mcp !== null && !Array.isArray(doc.mcp)
        ? ({ ...(doc.mcp as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    const prevServers =
      typeof prevMcp.servers === 'object' && prevMcp.servers !== null && !Array.isArray(prevMcp.servers)
        ? ({ ...(prevMcp.servers as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    for (const server of patch.mcpServers) {
      prevServers[server.name] = compileOpenCodeMcpEntry(server);
    }
    prevMcp.servers = prevServers;
    doc.mcp = prevMcp;
  }

  return `${JSON.stringify(doc, null, 2)}\n`;
}
