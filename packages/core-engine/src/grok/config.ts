import type {
  GrokConfigSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { compileGrokMcpToml, validateGrokMcpSpec } from './mcp.js';

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getGrokConfigPath(): string {
  return '~/.grok/config.toml';
}

export function validateGrokConfig(spec: GrokConfigSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (spec.mcpServers) {
    for (const server of spec.mcpServers) {
      const res = validateGrokMcpSpec(server);
      errors.push(...res.errors);
      findings.push(...res.findings);
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileGrokConfigToml(spec: GrokConfigSpec): string {
  const topLines: string[] = [];
  if (spec.model) topLines.push(`model = ${tomlString(spec.model)}`);
  if (spec.sandbox) topLines.push(`sandbox = ${tomlString(spec.sandbox)}`);

  const sections: string[] = [];
  if (topLines.length > 0) sections.push(`${topLines.join('\n')}\n`);
  for (const server of spec.mcpServers ?? []) {
    sections.push(compileGrokMcpToml(server));
  }
  if (spec.extraToml?.trim()) sections.push(`${spec.extraToml.trim()}\n`);

  return sections.join('\n');
}

function stripTomlSection(toml: string, sectionPrefix: string, name: string): string {
  const key = tomlKey(name);
  const headerRe = new RegExp(`^\\[${escapeRegExp(sectionPrefix)}\\.${escapeRegExp(key)}(?:\\.[^\\]]+)?\\]\\s*$`);
  const anySectionRe = /^\[[^\]]+\]\s*$/;
  const lines = toml.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (headerRe.test(line)) { skipping = true; continue; }
    if (skipping && anySectionRe.test(line)) skipping = false;
    if (!skipping) kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function replaceTopLevelKey(toml: string, key: string, renderedLine: string): string {
  const lines = toml.replace(/\r\n/g, '\n').split('\n');
  const keyRe = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=`);
  const firstSectionIdx = lines.findIndex((l) => /^\[[^\]]+\]\s*$/.test(l));
  const limit = firstSectionIdx === -1 ? lines.length : firstSectionIdx;
  let replaced = false;
  for (let i = 0; i < limit; i++) {
    if (keyRe.test(lines[i] ?? '')) { lines[i] = renderedLine; replaced = true; break; }
  }
  if (!replaced) lines.splice(firstSectionIdx === -1 ? lines.length : firstSectionIdx, 0, renderedLine);
  return lines.join('\n');
}

export function mergeGrokConfigToml(
  existingToml: string | null | undefined,
  patch: GrokConfigSpec,
): string {
  if (!existingToml || !existingToml.trim()) return compileGrokConfigToml(patch);

  let out = existingToml.replace(/\r\n/g, '\n').trimEnd();
  if (patch.model !== undefined) out = replaceTopLevelKey(out, 'model', `model = ${tomlString(patch.model)}`);
  if (patch.sandbox !== undefined) out = replaceTopLevelKey(out, 'sandbox', `sandbox = ${tomlString(patch.sandbox)}`);
  for (const server of patch.mcpServers ?? []) {
    out = stripTomlSection(out, 'mcp_servers', server.name);
    out = `${out}\n\n${compileGrokMcpToml(server).trimEnd()}`;
  }
  if (patch.extraToml?.trim()) out = `${out}\n\n${patch.extraToml.trim()}`;
  return `${out.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}
