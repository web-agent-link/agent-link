import type {
  OpenCodeMcpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { isEnvPlaceholder, validateMcpSpec } from '../mcp.js';

// OpenCode natively uses `{env:VAR}` (without leading `$`).
const OPENCODE_ENV_RE = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const OPENCODE_EMBEDDED_ENV_RE = /\{env:[A-Za-z_][A-Za-z0-9_]*\}/;
const BEARER_RE = /^Bearer\s+(.+)$/i;

export function isOpenCodeEnvPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (isEnvPlaceholder(trimmed)) return true;
  if (OPENCODE_ENV_RE.test(trimmed)) return true;
  const bearer = trimmed.match(BEARER_RE);
  if (bearer?.[1] && OPENCODE_ENV_RE.test(bearer[1].trim())) return true;
  return false;
}

/**
 * Validates an MCP server spec using OpenCode's native `{env:VAR}` placeholder
 * syntax and timeout/oauth options.
 */
export function validateOpenCodeMcpSpec(spec: OpenCodeMcpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const errors = [...base.errors];
  const findings: RiskFinding[] = [];

  for (const f of base.findings) {
    const headerMatch = f.reason.match(/^Header '([^']+)' appears to embed a raw secret/);
    if (headerMatch?.[1]) {
      const val = spec.headers?.[headerMatch[1]];
      if (val && isOpenCodeEnvPlaceholder(val)) {
        findings.push({
          severity: 'info',
          reason: `Header '${headerMatch[1]}' uses OpenCode {env:VAR} placeholder syntax`,
        });
        continue;
      }
    }
    const envMatch = f.reason.match(/^Env entry '([^']+)' contains a literal value/);
    if (envMatch?.[1]) {
      const val = spec.env?.[envMatch[1]];
      if (val && OPENCODE_EMBEDDED_ENV_RE.test(val)) {
        continue;
      }
    }
    findings.push(f);
  }

  const oc = spec.opencode;
  if (oc?.timeout !== undefined) {
    if (typeof oc.timeout === 'number') {
      if (oc.timeout <= 0) errors.push('OpenCode MCP timeout must be a positive number (ms)');
    } else if (typeof oc.timeout === 'object' && oc.timeout !== null) {
      if (oc.timeout.startup !== undefined && oc.timeout.startup <= 0) {
        errors.push('OpenCode MCP timeout.startup must be a positive number (ms)');
      }
      if (oc.timeout.catalog !== undefined && oc.timeout.catalog <= 0) {
        errors.push('OpenCode MCP timeout.catalog must be a positive number (ms)');
      }
    } else {
      errors.push('OpenCode MCP timeout must be a number or { startup, catalog } object');
    }
  }

  if (spec.transport !== 'stdio' && oc?.oauth === undefined) {
    findings.push({
      severity: 'info',
      reason: `Remote MCP '${spec.name}' defaults to oauth: true in OpenCode; set oauth: false for static header auth`,
    });
  }

  return { valid: errors.length === 0, errors, findings };
}

/**
 * Compiles an OpenCode MCP server entry for `opencode.jsonc` (`mcp.servers.<name>`).
 */
export function compileOpenCodeMcpEntry(spec: OpenCodeMcpServerSpec): Record<string, unknown> {
  const oc = spec.opencode;
  if (spec.transport === 'stdio') {
    return {
      type: 'local',
      command: [spec.command ?? '', ...(spec.args ?? [])],
      ...(spec.env && Object.keys(spec.env).length > 0 ? { environment: spec.env } : {}),
      ...(oc?.disabled !== undefined ? { disabled: oc.disabled } : {}),
      ...(oc?.timeout !== undefined ? { timeout: oc.timeout } : {}),
    };
  }
  return {
    type: 'remote',
    url: spec.url ?? '',
    ...(spec.headers && Object.keys(spec.headers).length > 0 ? { headers: spec.headers } : {}),
    ...(oc?.oauth !== undefined ? { oauth: oc.oauth } : {}),
    ...(oc?.disabled !== undefined ? { disabled: oc.disabled } : {}),
    ...(oc?.timeout !== undefined ? { timeout: oc.timeout } : {}),
  };
}
