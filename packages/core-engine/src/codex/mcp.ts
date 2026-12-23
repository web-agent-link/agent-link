import type {
  CodexMcpServerSpec,
  CodexToolApprovalMode,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_APPROVAL_MODES = new Set<CodexToolApprovalMode>(['auto', 'writes', 'prompt']);

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/**
 * Validates an MCP server spec including Codex-specific TOML options
 * (`bearer_token_env_var`, `env_http_headers`, timeouts, tool allow/deny lists).
 */
export function validateCodexMcpSpec(spec: CodexMcpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const errors = [...base.errors];
  const findings: RiskFinding[] = [...base.findings];
  const cx = spec.codex;

  if (!cx) {
    return { valid: errors.length === 0, errors, findings };
  }

  if (cx.bearerTokenEnvVar !== undefined && !ENV_VAR_NAME_RE.test(cx.bearerTokenEnvVar)) {
    errors.push(
      `Invalid bearer_token_env_var '${cx.bearerTokenEnvVar}'; expected an env variable name`,
    );
  }

  if (cx.startupTimeoutSec !== undefined && (typeof cx.startupTimeoutSec !== 'number' || cx.startupTimeoutSec <= 0)) {
    errors.push('startup_timeout_sec must be a positive number');
  }
  if (cx.toolTimeoutSec !== undefined && (typeof cx.toolTimeoutSec !== 'number' || cx.toolTimeoutSec <= 0)) {
    errors.push('tool_timeout_sec must be a positive number');
  }

  if (cx.envHttpHeaders) {
    for (const [headerName, envName] of Object.entries(cx.envHttpHeaders)) {
      if (!ENV_VAR_NAME_RE.test(envName)) {
        errors.push(`env_http_headers['${headerName}'] must reference a valid env var name (got '${envName}')`);
      }
    }
  }

  if (cx.defaultToolsApprovalMode !== undefined && !VALID_APPROVAL_MODES.has(cx.defaultToolsApprovalMode)) {
    errors.push(`Invalid default_tools_approval_mode '${String(cx.defaultToolsApprovalMode)}'`);
  }

  if (cx.enabledTools?.length && cx.disabledTools?.length) {
    const enabled = new Set(cx.enabledTools.map((t) => t.trim()));
    const overlap = cx.disabledTools.map((t) => t.trim()).filter((t) => enabled.has(t));
    if (overlap.length > 0) {
      findings.push({
        severity: 'info',
        reason: `MCP server '${spec.name}' lists tool(s) in both enabled_tools and disabled_tools (${overlap.join(', ')}); disabled_tools takes precedence`,
      });
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

/**
 * Compiles a full Codex `[mcp_servers.<name>]` TOML section including
 * Codex-specific options without altering the shared compiler in `../mcp.ts`.
 */
export function compileCodexMcpToml(spec: CodexMcpServerSpec): string {
  const key = tomlKey(spec.name);
  const cx = spec.codex;
  const lines = [`[mcp_servers.${key}]`];

  if (spec.transport === 'stdio') {
    lines.push(`command = ${tomlString(spec.command ?? '')}`);
    if (spec.args?.length) {
      lines.push(`args = [${spec.args.map(tomlString).join(', ')}]`);
    }
  } else {
    lines.push(`url = ${tomlString(spec.url ?? '')}`);
    if (cx?.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${tomlString(cx.bearerTokenEnvVar)}`);
    }
  }

  if (cx?.startupTimeoutSec !== undefined) {
    lines.push(`startup_timeout_sec = ${cx.startupTimeoutSec}`);
  }
  if (cx?.toolTimeoutSec !== undefined) {
    lines.push(`tool_timeout_sec = ${cx.toolTimeoutSec}`);
  }
  if (cx?.enabledTools?.length) {
    lines.push(`enabled_tools = [${cx.enabledTools.map(tomlString).join(', ')}]`);
  }
  if (cx?.disabledTools?.length) {
    lines.push(`disabled_tools = [${cx.disabledTools.map(tomlString).join(', ')}]`);
  }
  if (cx?.defaultToolsApprovalMode) {
    lines.push(`default_tools_approval_mode = ${tomlString(cx.defaultToolsApprovalMode)}`);
  }

  if (spec.transport === 'stdio' && spec.env && Object.keys(spec.env).length > 0) {
    lines.push('', `[mcp_servers.${key}.env]`);
    for (const [k, v] of Object.entries(spec.env)) {
      lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
    }
  }

  if (spec.transport !== 'stdio') {
    if (spec.headers && Object.keys(spec.headers).length > 0) {
      lines.push('', `[mcp_servers.${key}.http_headers]`);
      for (const [k, v] of Object.entries(spec.headers)) {
        lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
    if (cx?.envHttpHeaders && Object.keys(cx.envHttpHeaders).length > 0) {
      lines.push('', `[mcp_servers.${key}.env_http_headers]`);
      for (const [k, v] of Object.entries(cx.envHttpHeaders)) {
        lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
