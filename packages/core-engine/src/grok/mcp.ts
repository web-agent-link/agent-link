import type {
  GrokMcpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import { validateMcpSpec } from '../mcp.js';

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

export function validateGrokMcpSpec(spec: GrokMcpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const errors = [...base.errors];

  if (spec.startupTimeoutSec !== undefined && (typeof spec.startupTimeoutSec !== 'number' || spec.startupTimeoutSec <= 0)) {
    errors.push('Grok MCP startup_timeout_sec must be a positive number');
  }

  return { valid: errors.length === 0, errors, findings: base.findings };
}

export function compileGrokMcpToml(spec: GrokMcpServerSpec): string {
  const key = tomlKey(spec.name);
  const lines = [`[mcp_servers.${key}]`];

  if (spec.transport === 'stdio') {
    lines.push(`command = ${tomlString(spec.command ?? '')}`);
    if (spec.args?.length) lines.push(`args = [${spec.args.map(tomlString).join(', ')}]`);
  } else {
    lines.push(`url = ${tomlString(spec.url ?? '')}`);
  }
  if (spec.startupTimeoutSec !== undefined) {
    lines.push(`startup_timeout_sec = ${spec.startupTimeoutSec}`);
  }
  if (spec.transport === 'stdio' && spec.env && Object.keys(spec.env).length > 0) {
    lines.push('', `[mcp_servers.${key}.env]`);
    for (const [k, v] of Object.entries(spec.env)) lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
  }
  if (spec.transport !== 'stdio' && spec.headers && Object.keys(spec.headers).length > 0) {
    lines.push('', `[mcp_servers.${key}.http_headers]`);
    for (const [k, v] of Object.entries(spec.headers)) lines.push(`${tomlKey(k)} = ${tomlString(v)}`);
  }

  return `${lines.join('\n')}\n`;
}
