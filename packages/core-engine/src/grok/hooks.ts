import type {
  GrokHookFileSpec,
  GrokInstructionsSpec,
  GrokScope,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanGrokHooks } from './sanitize.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getGrokHookPath(id: string, scope: GrokScope = 'project'): string {
  return scope === 'global' ? `~/.grok/hooks/${id}.json` : `.grok/hooks/${id}.json`;
}

export function validateGrokHookFile(spec: GrokHookFileSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid Grok hook file id '${spec.id}'`);
  }
  if (!spec.hooks || typeof spec.hooks !== 'object') {
    errors.push('Grok hook file requires a hooks object');
  } else {
    for (const [event, matchers] of Object.entries(spec.hooks)) {
      if (!Array.isArray(matchers)) {
        errors.push(`Grok hook '${event}' must be an array of matchers`);
        continue;
      }
      for (const m of matchers) {
        if (!Array.isArray(m.hooks) || m.hooks.length === 0) {
          errors.push(`Grok hook '${event}' matcher requires a non-empty hooks array`);
          continue;
        }
        for (const h of m.hooks) {
          if (h.type === 'command' && !h.command?.trim()) {
            errors.push(`Grok hook '${event}' command handler requires non-empty command`);
          } else if (h.type === 'http' && !h.url?.trim()) {
            errors.push(`Grok hook '${event}' http handler requires non-empty URL`);
          }
        }
      }
    }
    findings.push(...scanGrokHooks(spec));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileGrokHookFileJson(spec: GrokHookFileSpec): string {
  return `${JSON.stringify({ hooks: spec.hooks }, null, 2)}\n`;
}

export function mergeGrokInstructions(
  existingContent: string | null | undefined,
  spec: GrokInstructionsSpec,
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
  const blockRe = new RegExp(`${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`);

  if (blockRe.test(existing)) return `${existing.replace(blockRe, block).trimEnd()}\n`;
  if (!existing.trim()) return `${block}\n`;
  return `${existing.trimEnd()}\n\n${block}\n`;
}

export function removeGrokInstructionsSection(existingContent: string, sectionId: string): string {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const startMarker = `<!-- agentlink:start:${sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${sectionId} -->`;
  const blockRe = new RegExp(`\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`);
  const stripped = normalized.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return stripped ? `${stripped}\n` : '';
}
