import type {
  ClaudeInlineAgentDef,
  ClaudePermissionMode,
  ClaudeSubagentSpec,
  RiskFinding,
  Scope,
  ValidationResult,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';
import { scanClaudeHooks, scanClaudePermissions } from './sanitize.js';
import { parseFrontmatterDocument } from './skill.js';

const VALID_PERMISSION_MODES = new Set<ClaudePermissionMode>([
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
]);

export function getClaudeSubagentPath(
  name: string,
  scope: Exclude<Scope, 'session'> = 'project',
): string {
  return scope === 'global' ? `~/.claude/agents/${name}.md` : `.claude/agents/${name}.md`;
}

export function validateClaudeSubagent(spec: ClaudeSubagentSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (!SAFE_ID_RE.test(spec.name)) {
    errors.push(`Invalid subagent name '${spec.name}'`);
  }
  if (!spec.description?.trim()) {
    errors.push('Subagent requires a non-empty description');
  }
  if (!spec.prompt?.trim()) {
    errors.push('Subagent requires a non-empty prompt body');
  }
  if (spec.permissionMode && !VALID_PERMISSION_MODES.has(spec.permissionMode)) {
    errors.push(`Invalid subagent permissionMode '${String(spec.permissionMode)}'`);
  }
  if (spec.maxTurns !== undefined && (!Number.isInteger(spec.maxTurns) || spec.maxTurns < 1)) {
    errors.push('Subagent maxTurns must be a positive integer');
  }
  if (spec.permissionMode || spec.tools?.length) {
    findings.push(
      ...scanClaudePermissions({
        defaultMode: spec.permissionMode,
        allow: spec.tools,
      }),
    );
  }
  if (spec.hooks) {
    findings.push(...scanClaudeHooks(spec.hooks));
  }

  return { valid: errors.length === 0, errors, findings };
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

/** Compiles a `ClaudeSubagentSpec` to a `.claude/agents/<name>.md` file. */
export function compileClaudeSubagentMarkdown(spec: ClaudeSubagentSpec): string {
  const lines = [
    '---',
    `name: ${spec.name}`,
    `description: ${yamlQuote(spec.description.trim())}`,
  ];
  if (spec.tools?.length) lines.push(`tools: ${spec.tools.join(', ')}`);
  if (spec.disallowedTools?.length) lines.push(`disallowedTools: ${spec.disallowedTools.join(', ')}`);
  if (spec.model) lines.push(`model: ${spec.model}`);
  if (spec.permissionMode) lines.push(`permissionMode: ${spec.permissionMode}`);
  if (spec.maxTurns !== undefined) lines.push(`maxTurns: ${spec.maxTurns}`);
  if (spec.skills?.length) lines.push(`skills: [${spec.skills.map(yamlQuote).join(', ')}]`);
  if (spec.memory) lines.push(`memory: ${spec.memory}`);
  lines.push('---', '', spec.prompt.trim(), '');
  return lines.join('\n');
}

function toStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string' && value.trim()) {
    return value.split(',').map((v) => v.trim()).filter(Boolean);
  }
  return undefined;
}

export function parseClaudeSubagentMarkdown(markdown: string): {
  subagent: ClaudeSubagentSpec | null;
  errors: string[];
} {
  const parsed = parseFrontmatterDocument(markdown);
  if (!parsed.data) return { subagent: null, errors: parsed.errors };

  const d = parsed.data;
  const spec: ClaudeSubagentSpec = {
    name: typeof d.name === 'string' ? d.name.trim() : '',
    description: typeof d.description === 'string' ? d.description.trim() : '',
    prompt: parsed.body.trim(),
  };
  const tools = toStringList(d.tools);
  if (tools?.length) spec.tools = tools;
  const disallowedTools = toStringList(d.disallowedTools);
  if (disallowedTools?.length) spec.disallowedTools = disallowedTools;
  if (typeof d.model === 'string' && d.model.trim()) spec.model = d.model.trim();
  if (typeof d.permissionMode === 'string') spec.permissionMode = d.permissionMode as ClaudePermissionMode;
  if (typeof d.maxTurns === 'number') spec.maxTurns = d.maxTurns;
  const skills = toStringList(d.skills);
  if (skills?.length) spec.skills = skills;
  if (d.memory === 'user' || d.memory === 'project' || d.memory === 'local') spec.memory = d.memory;

  const validation = validateClaudeSubagent(spec);
  if (!validation.valid) return { subagent: null, errors: validation.errors };
  return { subagent: spec, errors: [] };
}

/** Compiles subagent specs into the JSON map accepted by `claude --agents <json>`. */
export function compileClaudeInlineAgents(
  specs: ClaudeSubagentSpec[],
): Record<string, ClaudeInlineAgentDef> {
  const out: Record<string, ClaudeInlineAgentDef> = {};
  for (const spec of specs) {
    const def: ClaudeInlineAgentDef = {
      description: spec.description.trim(),
      prompt: spec.prompt.trim(),
    };
    if (spec.tools?.length) def.tools = spec.tools;
    if (spec.disallowedTools?.length) def.disallowedTools = spec.disallowedTools;
    if (spec.model) def.model = spec.model;
    out[spec.name] = def;
  }
  return out;
}
