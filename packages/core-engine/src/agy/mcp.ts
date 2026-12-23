import type {
  AgyMcpScope,
  McpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

export const AGY_MCP_PATHS: Record<AgyMcpScope, string> = {
  project: '.agents/mcp_config.json',
  global: '~/.gemini/config/mcp_config.json',
};

export function getAgyMcpConfigPath(scope: AgyMcpScope = 'project'): string {
  return AGY_MCP_PATHS[scope];
}

/**
 * Strips UTF-8 BOM, `//` and `/* ... *\/` comments, and trailing commas
 * outside JSON string literals to match `agy`'s tolerant `mcp_config.json` parser.
 */
export function stripAgyJsoncComments(raw: string): string {
  const noBom = raw.replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;

  while (i < noBom.length) {
    const ch = noBom[i]!;
    const next = noBom[i + 1];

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
      while (i < noBom.length && noBom[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < noBom.length && !(noBom[i] === '*' && noBom[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function validateAgyMcpSpec(spec: McpServerSpec): ValidationResult {
  return validateMcpSpec(spec);
}

function buildAgyMcpEntry(spec: McpServerSpec): Record<string, unknown> {
  if (spec.transport === 'stdio') {
    return {
      command: spec.command ?? '',
      ...(spec.args?.length ? { args: spec.args } : {}),
      ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
    };
  }
  return {
    type: spec.transport,
    url: spec.url ?? '',
    ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
  };
}

export function compileAgyMcpJson(specs: McpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const spec of specs) {
    mcpServers[spec.name] = buildAgyMcpEntry(spec);
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

export function mergeAgyMcpJson(
  existingJsonc: string | null | undefined,
  specs: McpServerSpec[],
): string {
  let doc: Record<string, unknown> = {};
  if (existingJsonc && existingJsonc.replace(/^\uFEFF/, '').trim().length > 0) {
    const parsed = JSON.parse(stripAgyJsoncComments(existingJsonc)) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Antigravity mcp_config.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }
  const existingServers =
    typeof doc.mcpServers === 'object' && doc.mcpServers !== null && !Array.isArray(doc.mcpServers)
      ? ({ ...(doc.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  for (const spec of specs) {
    existingServers[spec.name] = buildAgyMcpEntry(spec);
  }
  doc.mcpServers = existingServers;
  return `${JSON.stringify(doc, null, 2)}\n`;
}
