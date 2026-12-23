import type {
  OpenCodePermissionRule,
  OpenCodePluginEntry,
  OpenCodeRunOptions,
  RiskFinding,
} from '@web-agent-link/protocol';

/**
 * Scans OpenCode ordered permission rules (`last matching rule wins`).
 * Flags broad trailing allow rules and notes earlier denies that may be shadowed.
 */
export function scanOpenCodePermissions(rules: OpenCodePermissionRule[]): RiskFinding[] {
  const findings: RiskFinding[] = [];
  const seenDenies = new Map<string, number>();

  rules.forEach((rule, idx) => {
    const key = `${rule.action.trim()}::${rule.resource.trim()}`;
    const isWildcard = rule.resource.trim() === '*' || rule.action.trim() === '*';

    if (rule.effect === 'deny') {
      seenDenies.set(key, idx);
      return;
    }

    if (rule.effect === 'allow') {
      if (isWildcard) {
        findings.push({
          severity: 'high',
          reason: `Broad OpenCode allow rule (${rule.action} ${rule.resource}) overrides earlier restrictions (last rule wins)`,
        });
      }
      if (seenDenies.has(key)) {
        findings.push({
          severity: 'warning',
          reason: `Allow rule (${rule.action} ${rule.resource}) shadows an earlier deny rule (last rule wins)`,
        });
      }
    }
  });

  return findings;
}

export function scanOpenCodePlugins(plugins: OpenCodePluginEntry[]): RiskFinding[] {
  const findings: RiskFinding[] = [];
  for (const entry of plugins) {
    const target = typeof entry === 'string' ? entry.trim() : entry.package.trim();
    if (!target) continue;
    if (target.startsWith('./') || target.startsWith('../') || target.startsWith('/')) {
      findings.push({
        severity: 'warning',
        reason: `Local OpenCode plugin path '${target}' executes local code — review before enabling`,
      });
    } else if (!/@[0-9]/.test(target) && !target.includes('@')) {
      findings.push({
        severity: 'info',
        reason: `OpenCode plugin '${target}' is not version-pinned`,
      });
    }
  }
  return findings;
}

export function scanOpenCodeRunOptions(options: OpenCodeRunOptions): RiskFinding[] {
  const findings: RiskFinding[] = [];
  if (options.auto) {
    findings.push({
      severity: 'high',
      reason: '--auto automatically approves non-denied OpenCode permissions',
    });
  }
  if (options.share) {
    findings.push({
      severity: 'warning',
      reason: '--share publishes a web-accessible link for the session',
    });
  }
  return findings;
}
