import type {
  KiroHookFileSpec,
  KiroScope,
  KiroSteeringSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanKiroHooks } from './sanitize.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getKiroSteeringPath(id: string): string {
  return `.kiro/steering/${id}.md`;
}

export function validateKiroSteering(spec: KiroSteeringSpec): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid Kiro steering id '${spec.id}'`);
  }
  if (!spec.content?.trim()) {
    errors.push('Kiro steering file requires non-empty content');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function mergeKiroSteering(
  existingContent: string | null | undefined,
  spec: KiroSteeringSpec,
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

export function removeKiroSteeringSection(existingContent: string, sectionId: string): string {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const startMarker = `<!-- agentlink:start:${sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${sectionId} -->`;
  const blockRe = new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
  );
  const stripped = normalized.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return stripped ? `${stripped}\n` : '';
}

export function getKiroHookPath(id: string, scope: KiroScope = 'project'): string {
  return scope === 'global' ? `~/.kiro/hooks/${id}.json` : `.kiro/hooks/${id}.json`;
}

export function validateKiroHookFile(spec: KiroHookFileSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid Kiro hook file id '${spec.id}'`);
  }
  if (spec.version !== 'v1') {
    errors.push(`Unsupported Kiro hook file version '${String(spec.version)}' (expected 'v1')`);
  }
  if (!Array.isArray(spec.hooks) || spec.hooks.length === 0) {
    errors.push('Kiro hook file requires a non-empty hooks array');
  } else {
    for (const h of spec.hooks) {
      if (!h.name?.trim() || !h.trigger?.trim()) {
        errors.push('Each Kiro hook requires non-empty name and trigger');
      }
      if (h.action?.type !== 'command' || !h.action.command?.trim()) {
        errors.push(`Kiro hook '${h.name || 'unnamed'}' requires action.type "command" and non-empty command`);
      }
    }
    findings.push(...scanKiroHooks(spec));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileKiroHookFileJson(spec: KiroHookFileSpec): string {
  return `${JSON.stringify({ version: spec.version, hooks: spec.hooks }, null, 2)}\n`;
}
