import type {
  GrokHookFileSpec,
  GrokRunOptions,
  RiskFinding,
} from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

const DANGEROUS_HOOK_CMD_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;

export function scanGrokRunOptions(options: GrokRunOptions): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (options.yolo) {
    findings.push({
      severity: 'high',
      reason: '--yolo skips all Grok Build confirmation prompts',
    });
  }
  if (options.trust) {
    findings.push({
      severity: 'warning',
      reason: '--trust automatically trusts project-level hooks in .grok/hooks/',
    });
  }
  return findings;
}

export function scanGrokHooks(spec: GrokHookFileSpec): RiskFinding[] {
  const findings: RiskFinding[] = [];
  for (const [event, matchers] of Object.entries(spec.hooks ?? {})) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      for (const handler of matcher.hooks ?? []) {
        if (handler.type === 'command') {
          if (DANGEROUS_HOOK_CMD_RE.test(handler.command)) {
            findings.push({
              severity: 'high',
              reason: `Grok hook '${event}' executes a high-risk shell pattern: ${handler.command}`,
            });
          }
          for (const secret of scanTextForSecrets(handler.command)) {
            findings.push({
              severity: 'high',
              reason: `Grok hook '${event}' command may contain a hardcoded secret (${secret})`,
            });
          }
        } else if (handler.type === 'http') {
          try {
            const parsed = new URL(handler.url);
            const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
            if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
              findings.push({
                severity: 'high',
                reason: `Grok hook '${event}' HTTP URL must use https:// (or loopback http://): ${handler.url}`,
              });
            }
          } catch {
            findings.push({
              severity: 'high',
              reason: `Grok hook '${event}' has an invalid HTTP URL: ${handler.url}`,
            });
          }
        }
      }
    }
  }
  return findings;
}
