import type {
  GeminiExtensionManifest,
  GeminiSubagentSpec,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';

export function getGeminiSubagentPath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global' ? `~/.gemini/agents/${name}.md` : `.gemini/agents/${name}.md`;
}

export function validateGeminiSubagent(spec: GeminiSubagentSpec): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid Gemini subagent name '${spec.name}'`);
  }
  if (!spec.description?.trim()) {
    errors.push('Gemini subagent requires a non-empty description');
  }
  if (!spec.prompt?.trim()) {
    errors.push('Gemini subagent requires a non-empty prompt body');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileGeminiSubagentMarkdown(spec: GeminiSubagentSpec): string {
  const lines = [
    '---',
    `name: ${spec.name}`,
    `description: ${JSON.stringify(spec.description.trim())}`,
  ];
  if (spec.tools?.length) {
    lines.push(`tools: [${spec.tools.map((t) => JSON.stringify(t)).join(', ')}]`);
  }
  if (spec.model) lines.push(`model: ${spec.model}`);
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

export function parseGeminiSubagentMarkdown(markdown: string): {
  subagent: GeminiSubagentSpec | null;
  errors: string[];
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { subagent: null, errors: ['Gemini subagent markdown must begin with YAML frontmatter delimited by ---'] };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { subagent: null, errors: ['Gemini subagent YAML frontmatter is missing closing --- delimiter'] };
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

  const spec: GeminiSubagentSpec = {
    name: typeof data.name === 'string' ? data.name : '',
    description: typeof data.description === 'string' ? data.description : '',
    prompt: body,
  };
  if (Array.isArray(data.tools) && data.tools.length) spec.tools = data.tools;
  if (typeof data.model === 'string' && data.model.trim()) spec.model = data.model.trim();

  const validation = validateGeminiSubagent(spec);
  if (!validation.valid) return { subagent: null, errors: validation.errors };
  return { subagent: spec, errors: [] };
}

export function validateGeminiExtensionManifest(manifest: GeminiExtensionManifest): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(manifest.name)) {
    errors.push(`Invalid Gemini extension name '${manifest.name}'`);
  }
  if (!manifest.version?.trim()) {
    errors.push('Gemini extension manifest requires a non-empty version');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileGeminiExtensionManifest(manifest: GeminiExtensionManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
