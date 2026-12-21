import type { AgentId, SkillBundle, SkillFile } from '@web-agent-link/protocol';

const WINDOWS_RESERVED_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
export const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const TEXT_EXT_RE = /\.(md|markdown|txt|json|ya?ml|toml|csv|ts|tsx|js|mjs|cjs|py|sh|bash|zsh|ps1|psm1|bat|cmd|xml|html|css)$/i;

export const SKILL_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 1 * 1024 * 1024, // 1 MiB per file
  maxTotalBytes: 8 * 1024 * 1024, // 8 MiB per bundle
} as const;

export interface SkillFrontmatter {
  name: string;
  description: string;
  metadata: Record<string, string>;
  body: string;
}

export interface AgentSkillPaths {
  agentId: AgentId;
  projectDir: string;
  globalDir: string;
}

export const AGENT_SKILL_PATHS: Record<string, AgentSkillPaths> = {
  claude: { agentId: 'claude', projectDir: '.claude/skills', globalDir: '~/.claude/skills' },
  codex: { agentId: 'codex', projectDir: '.codex/skills', globalDir: '~/.codex/skills' },
  copilot: { agentId: 'copilot', projectDir: '.github/skills', globalDir: '~/.copilot/skills' },
  gemini: { agentId: 'gemini', projectDir: '.gemini/skills', globalDir: '~/.gemini/skills' },
  opencode: { agentId: 'opencode', projectDir: '.opencode/skills', globalDir: '~/.config/opencode/skills' },
};

export function getAgentSkillPaths(agentId: AgentId): AgentSkillPaths | null {
  return AGENT_SKILL_PATHS[agentId] ?? null;
}

export function normalizeSafeRelativePath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes('\0')) return null;
  const posix = rawPath.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || posix.startsWith('//')) {
    return null;
  }
  const parts = posix.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || WINDOWS_RESERVED_RE.test(p))) {
    return null;
  }
  return parts.join('/');
}

export function isValidBase64(value: string): boolean {
  const clean = value.replace(/\s+/g, '');
  if (clean.length === 0) return true;
  if (clean.length % 4 !== 0) return false;
  return STRICT_BASE64_RE.test(clean);
}

export function decodeBase64Strict(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (!isValidBase64(clean)) {
    throw new Error('Invalid base64 encoding');
  }
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(clean, 'base64'));
}

export function isTextSkillFile(filePath: string, mime?: string): boolean {
  if (mime && (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/yaml')) {
    return true;
  }
  return TEXT_EXT_RE.test(filePath);
}

export function decodeUtf8Fatal(bytes: Uint8Array): string {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  return decoder.decode(bytes);
}

export function parseSkillFrontmatter(markdown: string): {
  frontmatter: SkillFrontmatter | null;
  errors: string[];
} {
  const normalized = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: null, errors: ['SKILL.md must begin with YAML frontmatter delimited by ---'] };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { frontmatter: null, errors: ['SKILL.md YAML frontmatter is missing closing --- delimiter'] };
  }

  const headerText = normalized.slice(4, endIdx);
  const afterDelimiter = normalized.slice(endIdx + 4);
  const body = afterDelimiter.replace(/^\n/, '');

  const metadata: Record<string, string> = {};
  for (const rawLine of headerText.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (key) metadata[key] = value;
  }

  const errors: string[] = [];
  const name = metadata.name ?? '';
  const description = metadata.description ?? '';
  if (!name) errors.push('SKILL.md frontmatter missing required "name" field');
  if (!description) errors.push('SKILL.md frontmatter missing required "description" field');
  if (name && !SAFE_ID_RE.test(name)) {
    errors.push(`SKILL.md frontmatter "name" (${name}) must match ${SAFE_ID_RE.source}`);
  }

  if (errors.length > 0) {
    return { frontmatter: null, errors };
  }
  return { frontmatter: { name, description, metadata, body }, errors: [] };
}

export async function sha256Hex(input: Uint8Array): Promise<string> {
  const copy = new Uint8Array(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function computeBundleDigest(files: SkillFile[]): Promise<string> {
  const entries = [...files]
    .map((f) => ({ path: normalizeSafeRelativePath(f.path) ?? f.path, contentBase64: f.contentBase64 }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const lines: string[] = [];
  for (const entry of entries) {
    const hash = await sha256Hex(decodeBase64Strict(entry.contentBase64));
    lines.push(`${entry.path}\0${hash}`);
  }
  return sha256Hex(new TextEncoder().encode(lines.join('\n')));
}

export async function validateSkillBundleCore(
  bundle: SkillBundle,
): Promise<{ errors: string[]; frontmatter: SkillFrontmatter | null }> {
  const errors: string[] = [];
  let frontmatter: SkillFrontmatter | null = null;

  if (!SAFE_ID_RE.test(bundle.id)) {
    errors.push(`Invalid skill id '${bundle.id}'`);
  }
  if (!bundle.version || !bundle.version.trim()) {
    errors.push('Skill bundle requires a non-empty version');
  }
  if (!bundle.files.length) {
    errors.push('Skill bundle contains no files');
  }
  if (bundle.files.length > SKILL_LIMITS.maxFiles) {
    errors.push(`Skill bundle exceeds max file count (${bundle.files.length} > ${SKILL_LIMITS.maxFiles})`);
  }

  let hasSkillMd = false;
  let totalBytes = 0;
  let hasDecodeError = false;
  const seen = new Set<string>();

  for (const file of bundle.files) {
    const safe = normalizeSafeRelativePath(file.path);
    if (!safe) {
      errors.push(`Rejected unsafe path '${file.path}'`);
      continue;
    }
    const dedupeKey = safe.toLowerCase();
    if (seen.has(dedupeKey)) {
      errors.push(`Duplicate path '${safe}'`);
    }
    seen.add(dedupeKey);

    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Strict(file.contentBase64);
    } catch {
      hasDecodeError = true;
      errors.push(`Invalid base64 payload in '${safe}'`);
      continue;
    }

    if (bytes.byteLength > SKILL_LIMITS.maxFileBytes) {
      errors.push(`File '${safe}' exceeds max size (${bytes.byteLength} > ${SKILL_LIMITS.maxFileBytes} bytes)`);
    }
    totalBytes += bytes.byteLength;

    if (isTextSkillFile(safe, file.mime)) {
      try {
        const text = decodeUtf8Fatal(bytes);
        if (safe === 'SKILL.md') {
          hasSkillMd = true;
          const parsed = parseSkillFrontmatter(text);
          frontmatter = parsed.frontmatter;
          errors.push(...parsed.errors);
        }
      } catch {
        errors.push(`Invalid UTF-8 encoding in text file '${safe}'`);
        if (safe === 'SKILL.md') hasSkillMd = true;
      }
    } else if (safe === 'SKILL.md') {
      hasSkillMd = true;
    }
  }

  if (totalBytes > SKILL_LIMITS.maxTotalBytes) {
    errors.push(`Skill bundle exceeds max total size (${totalBytes} > ${SKILL_LIMITS.maxTotalBytes} bytes)`);
  }

  if (!hasSkillMd) {
    errors.push('Missing required root SKILL.md');
  }

  if (bundle.sha256 && !hasDecodeError) {
    const actual = await computeBundleDigest(bundle.files);
    if (actual !== bundle.sha256.toLowerCase()) {
      errors.push(`SHA-256 digest mismatch (expected ${bundle.sha256}, got ${actual})`);
    }
  }

  return { errors, frontmatter };
}
