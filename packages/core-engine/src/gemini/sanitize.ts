import type {
  GeminiApprovalMode,
  GeminiHooksConfig,
  RiskFinding,
} from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

const DANGEROUS_HOOK_CMD_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;

export function scanGeminiApprovalMode(
  mode?: GeminiApprovalMode,
  yolo?: boolean,
): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (yolo || mode === 'yolo') {
    findings.push({
      severity: 'high',
      reason: 'Gemini yolo approval mode auto-approves all tool executions without prompting',
    });
  } else if (mode === 'auto_edit') {
    findings.push({
      severity: 'warning',
      reason: 'Gemini auto_edit mode automatically approves file edits without prompting',
    });
  }
  return findings;
}

export function scanGeminiHooks(hooks: GeminiHooksConfig): RiskFinding[] {
  const findings: RiskFinding[] = [];

  for (const [event, matchers] of Object.entries(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      for (const handler of matcher.hooks ?? []) {
        if (DANGEROUS_HOOK_CMD_RE.test(handler.command)) {
          findings.push({
            severity: 'high',
            reason: `Hook '${event}' executes a high-risk shell pattern: ${handler.command}`,
          });
        }
        for (const secret of scanTextForSecrets(handler.command)) {
          findings.push({
            severity: 'high',
            reason: `Hook '${event}' command may contain a hardcoded secret (${secret})`,
          });
        }
      }
    }
  }

  return findings;
}
