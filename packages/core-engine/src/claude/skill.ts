import type {
  ClaudeEffortLevel,
  ClaudePermissionMode,
  ClaudeSkillFrontmatter,
} from '@web-agent-link/protocol';
import { SAFE_ID_RE } from '../skill.js';

const VALID_PERMISSION_MODES = new Set<ClaudePermissionMode>([
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
]);

const VALID_EFFORT_LEVELS = new Set<ClaudeEffortLevel>(['low', 'medium', 'high', 'max']);

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))
  ) {
    return s.slice(1, -1);
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((item) => stripQuotes(item))
      .filter((item) => item.length > 0);
  }
  return stripQuotes(trimmed);
}

/**
 * Lightweight, zero-dependency YAML frontmatter block parser supporting
 * scalars, booleans, inline arrays, block lists (`- item`), and 2-space nested maps.
 */
export function parseFrontmatterDocument(markdown: string): {
  data: Record<string, unknown> | null;
  body: string;
  errors: string[];
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return {
      data: null,
      body: normalized,
      errors: ['Markdown must begin with YAML frontmatter delimited by ---'],
    };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return {
      data: null,
      body: normalized,
      errors: ['YAML frontmatter is missing closing --- delimiter'],
    };
  }

  const headerLines = normalized.slice(4, endIdx).split('\n');
  const body = normalized.slice(endIdx + 4).replace(/^\n/, '');
  const data: Record<string, unknown> = {};

  let i = 0;
  while (i < headerLines.length) {
    const rawLine = headerLines[i] ?? '';
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }

    const colon = rawLine.indexOf(':');
    if (colon === -1) {
      i += 1;
      continue;
    }

    const key = rawLine.slice(0, colon).trim();
    const rest = rawLine.slice(colon + 1).trim();
    if (!key) {
      i += 1;
      continue;
    }

    if (rest.length > 0) {
      data[key] = parseScalar(rest);
      i += 1;
      continue;
    }

    // Check following indented lines for a block list or nested map.
    const children: string[] = [];
    let j = i + 1;
    while (j < headerLines.length) {
      const next = headerLines[j] ?? '';
      if (!next.trim() || next.trim().startsWith('#')) {
        j += 1;
        continue;
      }
      if (!/^\s+/.test(next)) break;
      children.push(next);
      j += 1;
    }

    if (children.length === 0) {
      data[key] = '';
    } else if (children.every((c) => c.trim().startsWith('- '))) {
      data[key] = children.map((c) => stripQuotes(c.trim().slice(2)));
    } else {
      const nested: Record<string, unknown> = {};
      for (const child of children) {
        const cColon = child.indexOf(':');
        if (cColon === -1) continue;
        const ck = child.slice(0, cColon).trim();
        const cv = child.slice(cColon + 1).trim();
        if (ck) nested[ck] = parseScalar(cv);
      }
      data[key] = nested;
    }
    i = j;
  }

  return { data, body, errors: [] };
}

function toStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * Parses and validates Claude Code's extended `SKILL.md` frontmatter without
 * modifying the shared agent-agnostic parser in `../skill.ts`.
 */
export function parseClaudeSkillFrontmatter(markdown: string): {
  frontmatter: ClaudeSkillFrontmatter | null;
  errors: string[];
} {
  const parsed = parseFrontmatterDocument(markdown);
  if (!parsed.data) {
    return { frontmatter: null, errors: parsed.errors };
  }

  const data = parsed.data;
  const errors: string[] = [];
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  const description = typeof data.description === 'string' ? data.description.trim() : '';

  if (!name) errors.push('SKILL.md frontmatter missing required "name" field');
  if (!description) errors.push('SKILL.md frontmatter missing required "description" field');
  if (name && !SAFE_ID_RE.test(name)) {
    errors.push(`SKILL.md frontmatter "name" (${name}) must match ${SAFE_ID_RE.source}`);
  }

  let permissionMode: ClaudePermissionMode | undefined;
  if (data['permission-mode'] !== undefined) {
    const mode = String(data['permission-mode']) as ClaudePermissionMode;
    if (!VALID_PERMISSION_MODES.has(mode)) {
      errors.push(`Invalid Claude skill permission-mode '${mode}'`);
    } else {
      permissionMode = mode;
    }
  }

  let effort: ClaudeEffortLevel | undefined;
  if (data.effort !== undefined) {
    const eff = String(data.effort) as ClaudeEffortLevel;
    if (!VALID_EFFORT_LEVELS.has(eff)) {
      errors.push(`Invalid Claude skill effort '${eff}'`);
    } else {
      effort = eff;
    }
  }

  let context: 'fork' | undefined;
  if (data.context !== undefined) {
    if (data.context === 'fork') {
      context = 'fork';
    } else {
      errors.push(`Invalid Claude skill context '${String(data.context)}' (expected 'fork')`);
    }
  }

  if (
    data['disable-model-invocation'] !== undefined &&
    typeof data['disable-model-invocation'] !== 'boolean'
  ) {
    errors.push('Claude skill "disable-model-invocation" must be a boolean');
  }
  if (data['user-invocable'] !== undefined && typeof data['user-invocable'] !== 'boolean') {
    errors.push('Claude skill "user-invocable" must be a boolean');
  }

  if (errors.length > 0) {
    return { frontmatter: null, errors };
  }

  const frontmatter: ClaudeSkillFrontmatter = {
    name,
    description,
    body: parsed.body,
    metadata: { ...data },
  };

  if (typeof data['argument-hint'] === 'string') frontmatter.argumentHint = data['argument-hint'];
  if (typeof data['disable-model-invocation'] === 'boolean') {
    frontmatter.disableModelInvocation = data['disable-model-invocation'];
  }
  if (typeof data['user-invocable'] === 'boolean') {
    frontmatter.userInvocable = data['user-invocable'];
  }
  const allowedTools = toStringList(data['allowed-tools']);
  if (allowedTools?.length) frontmatter.allowedTools = allowedTools;
  if (typeof data.model === 'string' && data.model.trim()) frontmatter.model = data.model.trim();
  if (permissionMode) frontmatter.permissionMode = permissionMode;
  if (context) frontmatter.context = context;
  if (typeof data.agent === 'string' && data.agent.trim()) frontmatter.agent = data.agent.trim();
  if (effort) frontmatter.effort = effort;

  return { frontmatter, errors: [] };
}
