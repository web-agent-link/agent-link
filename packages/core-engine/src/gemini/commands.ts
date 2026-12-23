import type {
  GeminiCommandSpec,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';

export function getGeminiCommandPath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global' ? `~/.gemini/commands/${name}.toml` : `.gemini/commands/${name}.toml`;
}

export function validateGeminiCommand(spec: GeminiCommandSpec): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid Gemini command name '${spec.name}'`);
  }
  if (!spec.description?.trim()) {
    errors.push('Gemini command requires a non-empty description');
  }
  if (!spec.prompt?.trim()) {
    errors.push('Gemini command requires a non-empty prompt');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileGeminiCommandToml(spec: GeminiCommandSpec): string {
  const body = spec.prompt.trim().replace(/"""/g, '\\"\\"\\"');
  return [
    `description = ${JSON.stringify(spec.description.trim())}`,
    'prompt = """',
    body,
    '"""',
    '',
  ].join('\n');
}

export function parseGeminiCommandToml(
  name: string,
  toml: string,
): { command: GeminiCommandSpec | null; errors: string[] } {
  const normalized = toml.replace(/\r\n/g, '\n');
  const descMatch = normalized.match(/^\s*description\s*=\s*"((?:\\.|[^"\\])*)"/m);
  const promptMultiMatch = normalized.match(/^\s*prompt\s*=\s*"""\n?([\s\S]*?)\n?"""/m);
  const promptSingleMatch = normalized.match(/^\s*prompt\s*=\s*"((?:\\.|[^"\\])*)"/m);

  const description = descMatch?.[1] ? JSON.parse(`"${descMatch[1]}"`) as string : '';
  const prompt = promptMultiMatch?.[1] !== undefined
    ? promptMultiMatch[1].replace(/\\"\\"\\"/g, '"""').trim()
    : promptSingleMatch?.[1]
      ? JSON.parse(`"${promptSingleMatch[1]}"`) as string
      : '';

  const spec: GeminiCommandSpec = { name, description, prompt };
  const validation = validateGeminiCommand(spec);
  if (!validation.valid) return { command: null, errors: validation.errors };
  return { command: spec, errors: [] };
}
