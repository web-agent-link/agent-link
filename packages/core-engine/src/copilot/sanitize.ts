import type { CopilotHookSpec, RiskFinding } from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

const BROAD_ALLOW_RE = /^(?:\*|shell|shell\(\*\)|write|write\(\*\))$/i;
const DANGEROUS_HOOK_CMD_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;

/**
 * Scans Copilot CLI `--allow-tool` / `--deny-tool` / `--allow-all` options.
 * Remember: deny rules always override allow rules in Copilot CLI.
 */
export function scanCopilotToolRules(options: {
  allowTools?: string[];
  denyTools?: string[];
  allowAll?: boolean;
}): RiskFinding[] {
  const findings: RiskFinding[] = [];

  if (options.allowAll) {
    findings.push({
      severity: 'high',
      reason: '--allow-all (--yolo) auto-approves all Copilot CLI tool executions',
    });
  }

  for (const rule of options.allowTools ?? []) {
    const trimmed = rule.trim();
    if (BROAD_ALLOW_RE.test(trimmed)) {
      findings.push({
        severity: 'high',
        reason: `Overly broad --allow-tool pattern '${trimmed}' grants unrestricted access`,
      });
    } else if (/^shell\(.*\*.*\)$/i.test(trimmed)) {
      findings.push({
        severity: 'warning',
        reason: `Wildcard shell allow pattern '${trimmed}' may permit unintended commands`,
      });
    }
  }

  if (options.allowTools?.length && options.denyTools?.length) {
    const denied = new Set(options.denyTools.map((d) => d.trim()));
    const overlap = options.allowTools.map((a) => a.trim()).filter((a) => denied.has(a));
    if (overlap.length > 0) {
      findings.push({
        severity: 'info',
        reason: `Tool pattern(s) appear in both allowTools and denyTools (${overlap.join(', ')}); deny always takes precedence`,
      });
    }
  }

  return findings;
}

/**
 * Scans Copilot lifecycle hook commands for high-risk shell patterns and hardcoded secrets.
 */
export function scanCopilotHooks(hooks: CopilotHookSpec[]): RiskFinding[] {
  const findings: RiskFinding[] = [];

  for (const hook of hooks) {
    if (DANGEROUS_HOOK_CMD_RE.test(hook.command)) {
      findings.push({
        severity: 'high',
        reason: `Hook '${hook.event}' executes a high-risk shell pattern: ${hook.command}`,
      });
    }
    for (const secret of scanTextForSecrets(hook.command)) {
      findings.push({
        severity: 'high',
        reason: `Hook '${hook.event}' command may contain a hardcoded secret (${secret})`,
      });
    }
  }

  return findings;
}
