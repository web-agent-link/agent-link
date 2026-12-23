import type {
  ClaudeMcpApprovalConfig,
  McpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { isEnvPlaceholder, validateMcpSpec } from '../mcp.js';

// Claude Code `.mcp.json` supports `${VAR}` and `${VAR:-default}` expansion.
const CLAUDE_ENV_EXPR_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/;
const CLAUDE_EMBEDDED_ENV_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/;
const BEARER_RE = /^Bearer\s+(.+)$/i;

export function isClaudeEnvPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (isEnvPlaceholder(trimmed)) return true;
  if (CLAUDE_ENV_EXPR_RE.test(trimmed)) return true;
  const bearer = trimmed.match(BEARER_RE);
  if (bearer?.[1] && CLAUDE_ENV_EXPR_RE.test(bearer[1].trim())) return true;
  return false;
}

/**
 * Validates an MCP spec with Claude Code's native `${VAR}` / `${VAR:-default}`
 * expansion rules in addition to the shared validator.
 */
export function validateClaudeMcpSpec(spec: McpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const findings: RiskFinding[] = [];

  for (const f of base.findings) {
    // Re-evaluate header/env warnings that may actually use Claude's `${VAR}` syntax.
    const headerMatch = f.reason.match(/^Header '([^']+)' appears to embed a raw secret/);
    if (headerMatch?.[1]) {
      const val = spec.headers?.[headerMatch[1]];
      if (val && isClaudeEnvPlaceholder(val)) {
        findings.push({
          severity: 'info',
          reason: `Header '${headerMatch[1]}' uses Claude env placeholder syntax`,
        });
        continue;
      }
    }
    const envMatch = f.reason.match(/^Env entry '([^']+)' contains a literal value/);
    if (envMatch?.[1]) {
      const val = spec.env?.[envMatch[1]];
      if (val && CLAUDE_EMBEDDED_ENV_RE.test(val)) {
        continue;
      }
    }
    findings.push(f);
  }

  return { valid: base.valid, errors: base.errors, findings };
}

/**
 * Builds the Claude Code permission allowlist entries for an MCP server's
 * `allowedTools` list (e.g. `mcp__<server>__<tool>`).
 */
export function compileClaudeMcpAllowedTools(spec: McpServerSpec): string[] {
  if (!spec.allowedTools?.length) return [];
  return spec.allowedTools.map((tool) => {
    const trimmed = tool.trim();
    if (trimmed.startsWith('mcp__')) return trimmed;
    return `mcp__${spec.name}__${trimmed}`;
  });
}

function dedupeStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean)));
}

/**
 * Non-destructively merges Claude Code MCP approval controls into an existing
 * `.claude/settings.json` document string.
 */
export function mergeClaudeMcpApprovals(
  existingSettingsJson: string | null | undefined,
  approvals: ClaudeMcpApprovalConfig,
): string {
  let doc: Record<string, unknown> = {};
  if (existingSettingsJson && existingSettingsJson.trim().length > 0) {
    const parsed = JSON.parse(existingSettingsJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Claude settings.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }

  if (approvals.enableAllProjectMcpServers !== undefined) {
    doc.enableAllProjectMcpServers = approvals.enableAllProjectMcpServers;
  }
  if (approvals.enabledMcpjsonServers) {
    const prev = Array.isArray(doc.enabledMcpjsonServers)
      ? (doc.enabledMcpjsonServers as string[])
      : [];
    doc.enabledMcpjsonServers = dedupeStrings([...prev, ...approvals.enabledMcpjsonServers]);
  }
  if (approvals.disabledMcpjsonServers) {
    const prev = Array.isArray(doc.disabledMcpjsonServers)
      ? (doc.disabledMcpjsonServers as string[])
      : [];
    doc.disabledMcpjsonServers = dedupeStrings([...prev, ...approvals.disabledMcpjsonServers]);
  }
  if (approvals.allowedMcpServers) {
    doc.allowedMcpServers = approvals.allowedMcpServers;
  }
  if (approvals.deniedMcpServers) {
    doc.deniedMcpServers = approvals.deniedMcpServers;
  }

  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * Removes a server name from `enabledMcpjsonServers` and `disabledMcpjsonServers`
 * inside an existing `.claude/settings.json` document string.
 */
export function removeClaudeMcpApproval(
  existingSettingsJson: string,
  serverName: string,
): string {
  const parsed = JSON.parse(existingSettingsJson) as unknown;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Existing Claude settings.json is not a JSON object');
  }
  const doc = { ...(parsed as Record<string, unknown>) };
  for (const key of ['enabledMcpjsonServers', 'disabledMcpjsonServers'] as const) {
    const arr = doc[key];
    if (Array.isArray(arr)) {
      doc[key] = arr.filter((entry) => entry !== serverName);
    }
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}
