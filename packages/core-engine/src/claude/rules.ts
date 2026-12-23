import type {
  ClaudeMemorySpec,
  ClaudeRuleSpec,
  RiskFinding,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';
import { SAFE_ID_RE } from '../skill.js';

export function getClaudeRulePath(
  id: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global' ? `~/.claude/rules/${id}.md` : `.claude/rules/${id}.md`;
}

export function validateClaudeRule(spec: ClaudeRuleSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid rule id '${spec.id}'`);
  }
  if (!spec.content?.trim()) {
    errors.push('Rule requires non-empty markdown content');
  } else {
    for (const secret of scanTextForSecrets(spec.content)) {
      findings.push({
        severity: 'high',
        reason: `Rule '${spec.id}' may contain a hardcoded secret (${secret})`,
      });
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileClaudeRuleMarkdown(spec: ClaudeRuleSpec): string {
  const body = spec.content.trim();
  if (!spec.paths?.length) {
    return `${body}\n`;
  }
  const lines = [
    '---',
    'paths:',
    ...spec.paths.map((p) => `  - ${JSON.stringify(p)}`),
    '---',
    '',
    body,
    '',
  ];
  return lines.join('\n');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Non-destructively merges content into a `CLAUDE.md` file.
 * When `spec.sectionId` is provided, updates or appends a bounded marker block
 * so unrelated user instructions remain untouched.
 */
export function mergeClaudeMemory(
  existingContent: string | null | undefined,
  spec: ClaudeMemorySpec,
): string {
  const existing = (existingContent ?? '').replace(/\r\n/g, '\n');
  const nextBody = spec.content.trim();

  if (!spec.sectionId) {
    if (!existing.trim()) return `${nextBody}\n`;
    return `${existing.trimEnd()}\n\n${nextBody}\n`;
  }

  const startMarker = `<!-- agentlink:start:${spec.sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${spec.sectionId} -->`;
  const block = `${startMarker}\n${nextBody}\n${endMarker}`;
  const blockRe = new RegExp(
    `${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`,
  );

  if (blockRe.test(existing)) {
    return `${existing.replace(blockRe, block).trimEnd()}\n`;
  }
  if (!existing.trim()) {
    return `${block}\n`;
  }
  return `${existing.trimEnd()}\n\n${block}\n`;
}

export function removeClaudeMemorySection(
  existingContent: string,
  sectionId: string,
): string {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const startMarker = `<!-- agentlink:start:${sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${sectionId} -->`;
  const blockRe = new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
  );
  const stripped = normalized.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return stripped ? `${stripped}\n` : '';
}
