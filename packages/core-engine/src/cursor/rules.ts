import type {
  CursorInstructionsSpec,
  CursorRuleSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanCursorRuleContent } from './sanitize.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

export function getCursorRulePath(id: string): string {
  return `.cursor/rules/${id}.mdc`;
}

export function validateCursorRule(spec: CursorRuleSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.id)) {
    errors.push(`Invalid Cursor rule id '${spec.id}'`);
  }
  if (!spec.content?.trim()) {
    errors.push('Cursor rule requires non-empty markdown content');
  } else {
    findings.push(...scanCursorRuleContent(spec.id, spec.content));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileCursorRuleMdc(spec: CursorRuleSpec): string {
  const lines = ['---'];
  if (spec.description?.trim()) {
    lines.push(`description: ${JSON.stringify(spec.description.trim())}`);
  }
  if (spec.globs?.length) {
    lines.push(`globs: [${spec.globs.map((g) => JSON.stringify(g)).join(', ')}]`);
  }
  if (spec.alwaysApply !== undefined) {
    lines.push(`alwaysApply: ${spec.alwaysApply}`);
  }
  lines.push('---', '', spec.content.trim(), '');
  return lines.join('\n');
}

export function parseCursorRuleMdc(
  id: string,
  markdown: string,
): { rule: CursorRuleSpec | null; errors: string[] } {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let body = normalized.trim();
  let description: string | undefined;
  let globs: string[] | undefined;
  let alwaysApply: boolean | undefined;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx === -1) {
      return { rule: null, errors: ['Cursor .mdc rule frontmatter is missing closing --- delimiter'] };
    }
    const header = normalized.slice(4, endIdx);
    body = normalized.slice(endIdx + 4).replace(/^\n/, '').trim();

    for (const rawLine of header.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();

      if (key === 'description') {
        description = stripQuotes(val);
      } else if (key === 'globs') {
        if (val.startsWith('[') && val.endsWith(']')) {
          const inner = val.slice(1, -1).trim();
          globs = inner ? inner.split(',').map((g) => stripQuotes(g)).filter(Boolean) : [];
        } else if (val) {
          globs = val.split(',').map((g) => stripQuotes(g)).filter(Boolean);
        }
      } else if (key === 'alwaysApply') {
        if (val === 'true') alwaysApply = true;
        else if (val === 'false') alwaysApply = false;
      }
    }
  }

  const rule: CursorRuleSpec = {
    id,
    content: body,
    ...(description ? { description } : {}),
    ...(globs?.length ? { globs } : {}),
    ...(alwaysApply !== undefined ? { alwaysApply } : {}),
  };

  const validation = validateCursorRule(rule);
  if (!validation.valid) return { rule: null, errors: validation.errors };
  return { rule, errors: [] };
}

export function mergeCursorInstructions(
  existingContent: string | null | undefined,
  spec: CursorInstructionsSpec,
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

export function removeCursorInstructionsSection(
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
