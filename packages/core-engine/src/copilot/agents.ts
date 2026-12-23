import type {
  CopilotAgentScope,
  CopilotCustomAgentSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanCopilotToolRules } from './sanitize.js';

export function getCopilotAgentPath(
  name: string,
  scope: CopilotAgentScope = 'project',
): string {
  return scope === 'global'
    ? `~/.copilot/agents/${name}.agent.md`
    : `.github/agents/${name}.agent.md`;
}

export function validateCopilotCustomAgent(spec: CopilotCustomAgentSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid Copilot custom agent name '${spec.name}'`);
  }
  if (!spec.description?.trim()) {
    errors.push('Copilot custom agent requires a non-empty description');
  }
  if (!spec.prompt?.trim()) {
    errors.push('Copilot custom agent requires a non-empty prompt body');
  }
  if (spec.tools?.length) {
    findings.push(...scanCopilotToolRules({ allowTools: spec.tools }));
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileCopilotCustomAgentMarkdown(spec: CopilotCustomAgentSpec): string {
  const lines = [
    '---',
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description.trim())}`,
  ];
  if (spec.tools?.length) {
    lines.push(`tools: [${spec.tools.map((t) => JSON.stringify(t)).join(', ')}]`);
  }
  if (spec.model) {
    lines.push(`model: ${spec.model}`);
  }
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

export function parseCopilotCustomAgentMarkdown(markdown: string): {
  agent: CopilotCustomAgentSpec | null;
  errors: string[];
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { agent: null, errors: ['Custom agent markdown must begin with YAML frontmatter delimited by ---'] };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { agent: null, errors: ['Custom agent YAML frontmatter is missing closing --- delimiter'] };
  }

  const header = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n/, '').trim();
  const data: Record<string, string | string[]> = {};

  for (const rawLine of header.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      data[key] = inner ? inner.split(',').map((item) => stripQuotes(item)).filter(Boolean) : [];
    } else {
      data[key] = stripQuotes(val);
    }
  }

  const spec: CopilotCustomAgentSpec = {
    name: typeof data.name === 'string' ? data.name : '',
    description: typeof data.description === 'string' ? data.description : '',
    prompt: body,
  };
  if (Array.isArray(data.tools) && data.tools.length) {
    spec.tools = data.tools;
  } else if (typeof data.tools === 'string' && data.tools.trim()) {
    spec.tools = data.tools.split(',').map((t) => t.trim()).filter(Boolean);
  }
  if (typeof data.model === 'string' && data.model.trim()) {
    spec.model = data.model.trim();
  }

  const validation = validateCopilotCustomAgent(spec);
  if (!validation.valid) return { agent: null, errors: validation.errors };
  return { agent: spec, errors: [] };
}
