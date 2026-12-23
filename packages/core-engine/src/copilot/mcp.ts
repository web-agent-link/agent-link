import type {
  CopilotMcpScope,
  McpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

export const COPILOT_MCP_PATHS: Record<CopilotMcpScope, string> = {
  project: '.mcp.json',
  github: '.github/mcp.json',
  global: '~/.copilot/mcp-config.json',
};

export function getCopilotMcpConfigPath(scope: CopilotMcpScope = 'global'): string {
  return COPILOT_MCP_PATHS[scope];
}

export function validateCopilotMcpSpec(spec: McpServerSpec): ValidationResult {
  return validateMcpSpec(spec);
}

/**
 * Emits a Copilot CLI MCP entry with explicit `type: "stdio" | "http" | "sse"`.
 */
export function compileCopilotMcpEntry(spec: McpServerSpec): Record<string, unknown> {
  if (spec.transport === 'stdio') {
    return {
      type: 'stdio',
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

export function compileCopilotMcpJson(specs: McpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const spec of specs) {
    mcpServers[spec.name] = compileCopilotMcpEntry(spec);
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

export function mergeCopilotMcpJson(
  existingJson: string | null | undefined,
  specs: McpServerSpec[],
): string {
  let doc: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Copilot MCP config is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }
  const existingServers =
    typeof doc.mcpServers === 'object' && doc.mcpServers !== null && !Array.isArray(doc.mcpServers)
      ? ({ ...(doc.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  for (const spec of specs) {
    existingServers[spec.name] = compileCopilotMcpEntry(spec);
  }
  doc.mcpServers = existingServers;
  return `${JSON.stringify(doc, null, 2)}\n`;
}
