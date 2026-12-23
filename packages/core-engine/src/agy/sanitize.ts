import type { RiskFinding } from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';

export function scanAgyRuleContent(ruleId: string, content: string): RiskFinding[] {
  const findings: RiskFinding[] = [];
  for (const secret of scanTextForSecrets(content)) {
    findings.push({
      severity: 'high',
      reason: `Antigravity rule '${ruleId}' may contain a hardcoded secret (${secret})`,
    });
  }
  return findings;
}
