import type {
  OpenCodeCommandSpec,
  OpenCodeInstructionsSpec,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { normalizeSafeRelativePath } from '../skill.js';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getOpenCodeCommandPath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  const safe = normalizeSafeRelativePath(name.replace(/\.md$/i, ''));
  if (!safe) {
    throw new Error(`Invalid OpenCode command name '${name}'`);
  }
  return scope === 'global'
    ? `~/.config/opencode/commands/${safe}.md`
    : `.opencode/commands/${safe}.md`;
}

export function validateOpenCodeCommand(spec: OpenCodeCommandSpec): ValidationResult {
  const errors: string[] = [];
  if (!normalizeSafeRelativePath(spec.name.replace(/\.md$/i, ''))) {
    errors.push(`Invalid or unsafe OpenCode command name '${spec.name}'`);
  }
  if (!spec.template?.trim()) {
    errors.push('OpenCode command requires a non-empty template body');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileOpenCodeCommandMarkdown(spec: OpenCodeCommandSpec): string {
  const lines = ['---'];
  if (spec.description?.trim()) lines.push(`description: ${JSON.stringify(spec.description.trim())}`);
  if (spec.agent?.trim()) lines.push(`agent: ${spec.agent.trim()}`);
  if (spec.model?.trim()) lines.push(`model: ${spec.model.trim()}`);
  lines.push('---', '', spec.template.trim(), '');
  return lines.join('\n');
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseOpenCodeCommandMarkdown(
  name: string,
  markdown: string,
): { command: OpenCodeCommandSpec | null; errors: string[] } {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let body = normalized.trim();
  const data: Record<string, string> = {};

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---', 4);
    if (endIdx === -1) {
      return { command: null, errors: ['OpenCode command YAML frontmatter is missing closing --- delimiter'] };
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
      if (key) data[key] = stripQuotes(val);
    }
  }

  const spec: OpenCodeCommandSpec = {
    name,
    template: body,
    ...(data.description ? { description: data.description } : {}),
    ...(data.agent ? { agent: data.agent } : {}),
    ...(data.model ? { model: data.model } : {}),
  };

  const validation = validateOpenCodeCommand(spec);
  if (!validation.valid) return { command: null, errors: validation.errors };
  return { command: spec, errors: [] };
}

export function mergeOpenCodeInstructions(
  existingContent: string | null | undefined,
  spec: OpenCodeInstructionsSpec,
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

export function removeOpenCodeInstructionsSection(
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
