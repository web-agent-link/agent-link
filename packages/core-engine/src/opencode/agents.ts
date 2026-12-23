import type {
  OpenCodeAgentSpec,
  RiskFinding,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanOpenCodePermissions } from './sanitize.js';

export function getOpenCodeAgentPath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global'
    ? `~/.config/opencode/agents/${name}.md`
    : `.opencode/agents/${name}.md`;
}

export function validateOpenCodeAgent(spec: OpenCodeAgentSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid OpenCode agent name '${spec.name}'`);
  }
  if (!spec.prompt?.trim()) {
    errors.push('OpenCode agent requires a non-empty prompt body');
  }
  if (spec.permissions?.length) {
    findings.push(...scanOpenCodePermissions(spec.permissions));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileOpenCodeAgentMarkdown(spec: OpenCodeAgentSpec): string {
  const lines = ['---', `name: ${spec.name}`];
  if (spec.description?.trim()) lines.push(`description: ${JSON.stringify(spec.description.trim())}`);
  if (spec.model?.trim()) lines.push(`model: ${spec.model.trim()}`);
  lines.push('---', '', spec.prompt.trim(), '');
  return lines.join('\n');
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseOpenCodeAgentMarkdown(markdown: string): {
  agent: OpenCodeAgentSpec | null;
  errors: string[];
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { agent: null, errors: ['OpenCode agent markdown must begin with YAML frontmatter delimited by ---'] };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { agent: null, errors: ['OpenCode agent YAML frontmatter is missing closing --- delimiter'] };
  }

  const header = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n/, '').trim();
  const data: Record<string, string> = {};

  for (const rawLine of header.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (key) data[key] = stripQuotes(val);
  }

  const spec: OpenCodeAgentSpec = {
    name: data.name ?? '',
    prompt: body,
    ...(data.description ? { description: data.description } : {}),
    ...(data.model ? { model: data.model } : {}),
  };

  const validation = validateOpenCodeAgent(spec);
  if (!validation.valid) return { agent: null, errors: validation.errors };
  return { agent: spec, errors: [] };
}
