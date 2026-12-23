import type {
  KiroCustomAgentSpec,
  KiroScope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';

export function getKiroAgentPath(name: string, scope: KiroScope = 'project'): string {
  return scope === 'global' ? `~/.kiro/agents/${name}.json` : `.kiro/agents/${name}.json`;
}

export function validateKiroAgent(spec: KiroCustomAgentSpec): ValidationResult {
  const errors: string[] = [];
  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid Kiro agent name '${spec.name}'`);
  }
  if (!spec.prompt?.trim()) {
    errors.push('Kiro agent requires a non-empty prompt');
  }
  return { valid: errors.length === 0, errors, findings: [] };
}

export function compileKiroAgentJson(spec: KiroCustomAgentSpec): string {
  const doc: Record<string, unknown> = {
    name: spec.name,
    ...(spec.description?.trim() ? { description: spec.description.trim() } : {}),
    prompt: spec.prompt.trim(),
    ...(spec.model?.trim() ? { model: spec.model.trim() } : {}),
    ...(spec.tools?.length ? { tools: spec.tools } : {}),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
