import type {
  ClaudeOutputStyleSpec,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { parseFrontmatterDocument } from './skill.js';

export function getClaudeOutputStylePath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global'
    ? `~/.claude/output-styles/${name}.md`
    : `.claude/output-styles/${name}.md`;
}

export function validateClaudeOutputStyle(spec: ClaudeOutputStyleSpec): ValidationResult {
  const errors: string[] = [];

  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid output style name '${spec.name}'`);
  }
  if (!spec.description?.trim()) {
    errors.push('Output style requires a non-empty description');
  }
  if (!spec.prompt?.trim()) {
    errors.push('Output style requires a non-empty prompt body');
  }

  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileClaudeOutputStyleMarkdown(spec: ClaudeOutputStyleSpec): string {
  const lines = [
    '---',
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description.trim())}`,
  ];
  if (spec.keepCodingInstructions !== undefined) {
    lines.push(`keep-coding-instructions: ${spec.keepCodingInstructions}`);
  }
  lines.push('---', '', spec.prompt.trim(), '');
  return lines.join('\n');
}

export function parseClaudeOutputStyleMarkdown(markdown: string): {
  style: ClaudeOutputStyleSpec | null;
  errors: string[];
} {
  const parsed = parseFrontmatterDocument(markdown);
  if (!parsed.data) return { style: null, errors: parsed.errors };

  const d = parsed.data;
  const spec: ClaudeOutputStyleSpec = {
    name: typeof d.name === 'string' ? d.name.trim() : '',
    description: typeof d.description === 'string' ? d.description.trim() : '',
    prompt: parsed.body.trim(),
  };
  if (typeof d['keep-coding-instructions'] === 'boolean') {
    spec.keepCodingInstructions = d['keep-coding-instructions'];
  }

  const validation = validateClaudeOutputStyle(spec);
  if (!validation.valid) return { style: null, errors: validation.errors };
  return { style: spec, errors: [] };
}
