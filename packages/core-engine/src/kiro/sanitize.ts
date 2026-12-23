import type {
  KiroHookFileSpec,
  KiroRunOptions,
  RiskFinding,
} from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

const DANGEROUS_HOOK_CMD_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;

export function scanKiroRunOptions(options: KiroRunOptions): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (options.trustAllTools) {
    findings.push({
      severity: 'high',
      reason: '--trust-all-tools bypasses all Kiro CLI tool approval prompts',
    });
  }
  return findings;
}

export function scanKiroHooks(spec: KiroHookFileSpec): RiskFinding[] {
  const findings: RiskFinding[] = [];
  for (const hook of spec.hooks ?? []) {
    const cmd = hook.action?.command ?? '';
    if (DANGEROUS_HOOK_CMD_RE.test(cmd)) {
      findings.push({
        severity: 'high',
        reason: `Kiro hook '${hook.name}' (${hook.trigger}) executes a high-risk shell pattern: ${cmd}`,
      });
    }
    for (const secret of scanTextForSecrets(cmd)) {
      findings.push({
        severity: 'high',
        reason: `Kiro hook '${hook.name}' command may contain a hardcoded secret (${secret})`,
      });
    }
  }
  return findings;
}
