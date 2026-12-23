import type {
  KiroMcpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

export function getKiroMcpConfigPath(): string {
  return '.kiro/settings/mcp.json';
}

export function validateKiroMcpSpec(spec: KiroMcpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const errors = [...base.errors];
  const findings = [...base.findings];

  if (spec.autoApprove?.includes('*')) {
    findings.push({
      severity: 'high',
      reason: `Kiro MCP '${spec.name}' autoApprove contains wildcard '*'`,
    });
  }

  return { valid: errors.length === 0, errors, findings };
}

function buildKiroMcpEntry(spec: KiroMcpServerSpec): Record<string, unknown> {
  const base: Record<string, unknown> =
    spec.transport === 'stdio'
      ? {
          command: spec.command ?? '',
          ...(spec.args?.length ? { args: spec.args } : {}),
          ...(spec.env && Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
        }
      : {
          type: spec.transport,
          url: spec.url ?? '',
          ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
        };
  if (spec.autoApprove?.length) base.autoApprove = spec.autoApprove;
  return base;
}

export function compileKiroMcpJson(specs: KiroMcpServerSpec[]): string {
  const mcpServers: Record<string, unknown> = {};
  for (const spec of specs) {
    mcpServers[spec.name] = buildKiroMcpEntry(spec);
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

export function mergeKiroMcpJson(
  existingJson: string | null | undefined,
  specs: KiroMcpServerSpec[],
): string {
  let doc: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Kiro mcp.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }
  const existingServers =
    typeof doc.mcpServers === 'object' && doc.mcpServers !== null && !Array.isArray(doc.mcpServers)
      ? ({ ...(doc.mcpServers as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  for (const spec of specs) {
    existingServers[spec.name] = buildKiroMcpEntry(spec);
  }
  doc.mcpServers = existingServers;
  return `${JSON.stringify(doc, null, 2)}\n`;
}
