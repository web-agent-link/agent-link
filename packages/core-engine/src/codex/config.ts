import type {
  CodexApprovalPolicy,
  CodexConfigScope,
  CodexConfigSpec,
  CodexPermissionProfile,
  CodexSandboxMode,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { compileCodexMcpToml, validateCodexMcpSpec } from './mcp.js';
import { scanCodexConfig } from './sanitize.js';

const VALID_SANDBOX_MODES = new Set<CodexSandboxMode>([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
const VALID_APPROVAL_POLICIES = new Set<CodexApprovalPolicy>([
  'on-request',
  'granular',
  'never',
]);
const LEGACY_PROFILE_TABLE_RE = /^\s*\[profiles\.[^\]]+\]/m;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getCodexConfigPath(
  scope: CodexConfigScope = 'project',
  profileName?: string,
): string {
  if (scope === 'global') return '~/.codex/config.toml';
  if (scope === 'profile') {
    if (!profileName || !SAFE_ID_RE.test(profileName)) {
      throw new Error(`Invalid or missing Codex profile name '${profileName ?? ''}'`);
    }
    return `~/.codex/${profileName}.config.toml`;
  }
  return '.codex/config.toml';
}

export function validateCodexConfig(spec: CodexConfigSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (spec.sandboxMode !== undefined && !VALID_SANDBOX_MODES.has(spec.sandboxMode)) {
    errors.push(`Invalid sandbox_mode '${String(spec.sandboxMode)}'`);
  }
  if (spec.approvalPolicy !== undefined && !VALID_APPROVAL_POLICIES.has(spec.approvalPolicy)) {
    errors.push(`Invalid approval_policy '${String(spec.approvalPolicy)}'`);
  }
  if (spec.sandboxMode && spec.defaultPermissions) {
    errors.push('sandbox_mode and default_permissions are mutually exclusive in Codex config.toml');
  }
  if (spec.extraToml && LEGACY_PROFILE_TABLE_RE.test(spec.extraToml)) {
    errors.push('Legacy inline [profiles.*] tables are deprecated in Codex; use standalone profile files');
  }

  if (spec.permissions) {
    for (const [name] of Object.entries(spec.permissions)) {
      if (!SAFE_ID_RE.test(name)) {
        errors.push(`Invalid permission profile name '${name}'`);
      }
    }
  }

  if (spec.mcpServers) {
    for (const server of spec.mcpServers) {
      const res = validateCodexMcpSpec(server);
      errors.push(...res.errors);
      findings.push(...res.findings);
    }
  }

  findings.push(...scanCodexConfig(spec));
  return { valid: errors.length === 0, errors, findings };
}

function compilePermissionSection(name: string, profile: CodexPermissionProfile): string {
  const lines = [`[permissions.${tomlKey(name)}]`];
  if (profile.extends) lines.push(`extends = ${tomlString(profile.extends)}`);
  if (profile.networkAccess !== undefined) lines.push(`network_access = ${profile.networkAccess}`);
  if (profile.writableRoots?.length) {
    lines.push(`writable_roots = [${profile.writableRoots.map(tomlString).join(', ')}]`);
  }
  if (profile.excludeTmpdirEnvVar !== undefined) {
    lines.push(`exclude_tmpdir_env_var = ${profile.excludeTmpdirEnvVar}`);
  }
  return `${lines.join('\n')}\n`;
}

export function compileCodexConfigToml(spec: CodexConfigSpec): string {
  const topLines: string[] = [];
  if (spec.model) topLines.push(`model = ${tomlString(spec.model)}`);
  if (spec.sandboxMode) topLines.push(`sandbox_mode = ${tomlString(spec.sandboxMode)}`);
  if (spec.defaultPermissions) topLines.push(`default_permissions = ${tomlString(spec.defaultPermissions)}`);
  if (spec.approvalPolicy) topLines.push(`approval_policy = ${tomlString(spec.approvalPolicy)}`);

  const sections: string[] = [];
  if (topLines.length > 0) sections.push(`${topLines.join('\n')}\n`);

  if (spec.permissions) {
    for (const [name, profile] of Object.entries(spec.permissions)) {
      sections.push(compilePermissionSection(name, profile));
    }
  }

  if (spec.mcpServers?.length) {
    for (const server of spec.mcpServers) {
      sections.push(compileCodexMcpToml(server));
    }
  }

  if (spec.extraToml?.trim()) {
    sections.push(`${spec.extraToml.trim()}\n`);
  }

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
    if (headerRe.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && anySectionRe.test(line)) {
      skipping = false;
    }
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
    if (keyRe.test(lines[i] ?? '')) {
      lines[i] = renderedLine;
      replaced = true;
      break;
    }
  }
  if (!replaced) {
    const insertAt = firstSectionIdx === -1 ? lines.length : firstSectionIdx;
    lines.splice(insertAt, 0, renderedLine);
  }
  return lines.join('\n');
}

/**
 * Non-destructively merges a `CodexConfigSpec` into an existing `config.toml`,
 * preserving unrelated top-level keys and sections.
 */
export function mergeCodexConfigToml(
  existingToml: string | null | undefined,
  patch: CodexConfigSpec,
): string {
  if (!existingToml || !existingToml.trim()) {
    return compileCodexConfigToml(patch);
  }

  let out = existingToml.replace(/\r\n/g, '\n').trimEnd();

  if (patch.model !== undefined) {
    out = replaceTopLevelKey(out, 'model', `model = ${tomlString(patch.model)}`);
  }
  if (patch.sandboxMode !== undefined) {
    out = replaceTopLevelKey(out, 'sandbox_mode', `sandbox_mode = ${tomlString(patch.sandboxMode)}`);
  }
  if (patch.defaultPermissions !== undefined) {
    out = replaceTopLevelKey(out, 'default_permissions', `default_permissions = ${tomlString(patch.defaultPermissions)}`);
  }
  if (patch.approvalPolicy !== undefined) {
    out = replaceTopLevelKey(out, 'approval_policy', `approval_policy = ${tomlString(patch.approvalPolicy)}`);
  }

  if (patch.permissions) {
    for (const [name, profile] of Object.entries(patch.permissions)) {
      out = stripTomlSection(out, 'permissions', name);
      out = `${out}\n\n${compilePermissionSection(name, profile).trimEnd()}`;
    }
  }

  if (patch.mcpServers?.length) {
    for (const server of patch.mcpServers) {
      out = stripTomlSection(out, 'mcp_servers', server.name);
      out = `${out}\n\n${compileCodexMcpToml(server).trimEnd()}`;
    }
  }

  if (patch.extraToml?.trim()) {
    out = `${out}\n\n${patch.extraToml.trim()}`;
  }

  return `${out.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}
