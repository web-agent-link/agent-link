import type {
  CursorMcpScope,
  McpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

export const CURSOR_MCP_PATHS: Record<CursorMcpScope, string> = {
  project: '.cursor/mcp.json',
  global: '~/.cursor/mcp.json',
};

export function getCursorMcpConfigPath(scope: CursorMcpScope = 'project'): string {
  return CURSOR_MCP_PATHS[scope];
}

export function validateCursorMcpSpec(spec: McpServerSpec): ValidationResult {
  return validateMcpSpec(spec);
}

function buildCursorMcpEntry(spec: McpServerSpec): Record<string, unknown> {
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

export function compileCursorMcpJson(specs: McpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const spec of specs) {
    mcpServers[spec.name] = buildCursorMcpEntry(spec);
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

export function mergeCursorMcpJson(
  existingJson: string | null | undefined,
  specs: McpServerSpec[],
): string {
  let doc: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Cursor mcp.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }
  const existingServers =
    typeof doc.mcpServers === 'object' && doc.mcpServers !== null && !Array.isArray(doc.mcpServers)
      ? ({ ...(doc.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  for (const spec of specs) {
    existingServers[spec.name] = buildCursorMcpEntry(spec);
  }
  doc.mcpServers = existingServers;
  return `${JSON.stringify(doc, null, 2)}\n`;
}
