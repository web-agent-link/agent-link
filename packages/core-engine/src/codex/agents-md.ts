import type {
  CodexAgentsMdSpec,
  CodexExecRuleSpec,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanCodexExecRules } from './sanitize.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Non-destructively merges content into `AGENTS.md` / `AGENTS.override.md`.
 * Uses bounded comment markers when `spec.sectionId` is set.
 */
export function mergeCodexAgentsMd(
  existingContent: string | null | undefined,
  spec: CodexAgentsMdSpec,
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

export function removeCodexAgentsMdSection(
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

export function getCodexExecRulePath(
  id: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global' ? `~/.codex/rules/${id}.rules` : `.codex/rules/${id}.rules`;
}

export function validateCodexExecRule(spec: CodexExecRuleSpec): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid execpolicy rule id '${spec.id}'`);
  }
  if (!spec.content?.trim()) {
    errors.push('Execpolicy rule requires non-empty content');
  }
  const findings = spec.content ? scanCodexExecRules(spec.content) : [];
  return { valid: errors.length === 0, errors, findings };
}

export function compileCodexExecRule(spec: CodexExecRuleSpec): string {
  return `${spec.content.trim()}\n`;
}
