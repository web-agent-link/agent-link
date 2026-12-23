import type { CodexConfigSpec, RiskFinding } from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

const LEGACY_PROFILE_TABLE_RE = /^\s*\[profiles\.[^\]]+\]/m;
const DANGEROUS_RULE_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;
const BROAD_ALLOW_RULE_RE = /pattern\s*=\s*\[\s*(?:"\*"|'[^']*'|"\w+")\s*\][\s\S]{0,80}decision\s*=\s*["']allow["']/i;

/**
 * Scans a Codex `config.toml` specification for unsafe sandbox/approval combinations,
 * mutually exclusive permission settings, and deprecated inline `[profiles.*]` tables.
 */
export function scanCodexConfig(spec: CodexConfigSpec): RiskFinding[] {
  const findings: RiskFinding[] = [];

  if (spec.sandboxMode === 'danger-full-access') {
    findings.push({
      severity: 'high',
      reason: 'sandbox_mode "danger-full-access" disables filesystem and execution sandboxing',
    });
  }

  if (spec.sandboxMode && spec.defaultPermissions) {
    findings.push({
      severity: 'high',
      reason: 'sandbox_mode and default_permissions must not be set together in the same config.toml',
    });
  }

  if (spec.approvalPolicy === 'never') {
    const isWrite = spec.sandboxMode === 'workspace-write' || spec.sandboxMode === 'danger-full-access';
    findings.push({
      severity: isWrite ? 'high' : 'warning',
      reason: isWrite
        ? 'approval_policy "never" combined with write access skips interactive confirmation'
        : 'approval_policy "never" fails immediately instead of prompting on boundary crossings',
    });
  }

  if (spec.permissions) {
    for (const [name, profile] of Object.entries(spec.permissions)) {
      if (profile.networkAccess === true) {
        findings.push({
          severity: 'warning',
          reason: `Permission profile '${name}' enables network access`,
        });
      }
    }
  }

  if (spec.extraToml && LEGACY_PROFILE_TABLE_RE.test(spec.extraToml)) {
    findings.push({
      severity: 'warning',
      reason: 'Legacy inline [profiles.*] tables are deprecated in Codex; use standalone $CODEX_HOME/<name>.config.toml files',
    });
  }

  return findings;
}

/**
 * Scans Codex `.codex/rules/*.rules` execpolicy content for high-risk shell patterns,
 * overly broad allow rules, and hardcoded secrets.
 */
export function scanCodexExecRules(content: string): RiskFinding[] {
  const findings: RiskFinding[] = [];

  if (DANGEROUS_RULE_RE.test(content)) {
    findings.push({
      severity: 'high',
      reason: 'Execpolicy rule references a high-risk shell pattern',
    });
  }

  if (BROAD_ALLOW_RULE_RE.test(content)) {
    findings.push({
      severity: 'warning',
      reason: 'Broad single-token prefix_rule allow entry may permit unintended commands',
    });
  }

  for (const secret of scanTextForSecrets(content)) {
    findings.push({
      severity: 'high',
      reason: `Execpolicy rule may contain a hardcoded secret (${secret})`,
    });
  }

  return findings;
}
