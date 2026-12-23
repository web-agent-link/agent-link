import type { CursorRunOptions, RiskFinding } from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

export function scanCursorRunOptions(options: CursorRunOptions): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (options.approveMcps) {
    findings.push({
      severity: 'warning',
      reason: '--approve-mcps automatically approves all configured MCP servers at startup',
    });
  }
  return findings;
}

export function scanCursorRuleContent(ruleId: string, content: string): RiskFinding[] {
  const findings: RiskFinding[] = [];
  for (const secret of scanTextForSecrets(content)) {
    findings.push({
      severity: 'high',
      reason: `Cursor rule '${ruleId}' may contain a hardcoded secret (${secret})`,
    });
  }
  return findings;
}
