import type {
  AgyMemorySpec,
  AgyRuleSpec,
  AgyScope,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanAgyRuleContent } from './sanitize.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getAgyRulePath(id: string, scope: AgyScope = 'project'): string {
  return scope === 'global' ? `~/.gemini/rules/${id}.md` : `.agents/rules/${id}.md`;
}

export function validateAgyRule(spec: AgyRuleSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid Antigravity rule id '${spec.id}'`);
  }
  if (!spec.content?.trim()) {
    errors.push('Antigravity rule requires non-empty markdown content');
  } else {
    findings.push(...scanAgyRuleContent(spec.id, spec.content));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileAgyRuleMarkdown(spec: AgyRuleSpec): string {
  return `${spec.content.trim()}\n`;
}

export function mergeAgyMemory(
  existingContent: string | null | undefined,
  spec: AgyMemorySpec,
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
  if (!existing.trim()) return `${block}\n`;
  return `${existing.trimEnd()}\n\n${block}\n`;
}

export function removeAgyMemorySection(existingContent: string, sectionId: string): string {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const startMarker = `<!-- agentlink:start:${sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${sectionId} -->`;
  const blockRe = new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
  );
  const stripped = normalized.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return stripped ? `${stripped}\n` : '';
}
