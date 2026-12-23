import type {
  CursorConfigPack,
  CursorMcpScope,
  CursorRuleSpec,
  McpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileCursorMcpJson,
  compileCursorRuleMdc,
  getCursorMcpConfigPath,
  getCursorRulePath,
  mergeCursorInstructions,
  mergeCursorMcpJson,
  normalizeSafeRelativePath,
  validateCursorMcpSpec,
  validateCursorRule,
} from '@web-agent-link/core-engine';
import {
  createZipArchive,
  type DirectoryHandleLike,
  type ExportFileEntry,
  type SaveToDirectoryOptions,
  type SaveToDirectoryResult,
} from './fallback.js';

function toArchiveRelativePath(rawPath: string): string {
  const withoutHome = rawPath.replace(/^~[\\/]/, '');
  const safe = normalizeSafeRelativePath(withoutHome);
  if (!safe) throw new Error(`Unsafe archive path '${rawPath}'`);
  return safe;
}

export function previewCursorRule(spec: CursorRuleSpec): {
  path: string;
  validation: ValidationResult;
  mdc: string;
} {
  return {
    path: getCursorRulePath(spec.id),
    validation: validateCursorRule(spec),
    mdc: compileCursorRuleMdc(spec),
  };
}

export function previewCursorMcp(
  spec: McpServerSpec,
  scope: CursorMcpScope = 'project',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getCursorMcpConfigPath(scope),
    validation: validateCursorMcpSpec(spec),
    compiled: compileCursorMcpJson([spec]),
  };
}

export function buildCursorExportPlan(pack: CursorConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Cursor CLI Export', ''];

  for (const rule of pack.rules ?? []) {
    const target = toArchiveRelativePath(getCursorRulePath(rule.id));
    entries.push({ relativePath: target, bytes: enc.encode(compileCursorRuleMdc(rule)) });
    readmeLines.push(`- Rule \`${rule.id}\` -> \`${target}\``);
  }

  if (pack.instructions?.length) {
    let content: string | null = null;
    for (const item of pack.instructions) content = mergeCursorInstructions(content, item);
    if (content) {
      entries.push({ relativePath: 'AGENTS.md', bytes: enc.encode(content) });
      readmeLines.push('- Instructions -> `AGENTS.md`');
    }
  }

  if (pack.mcpServers?.length) {
    const target = toArchiveRelativePath(getCursorMcpConfigPath('project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileCursorMcpJson(pack.mcpServers)) });
    readmeLines.push(`- MCP servers -> \`${target}\``);
  }

  entries.push({ relativePath: 'AGENTLINK-README.md', bytes: enc.encode(`${readmeLines.join('\n')}\n`) });
  return entries;
}

export function downloadCursorPackZip(
  pack: CursorConfigPack,
  filename = 'agentlink-cursor-pack.zip',
): Uint8Array {
  const zipBytes = createZipArchive(buildCursorExportPlan(pack));
  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const copy = new Uint8Array(zipBytes);
    const blob = new Blob([copy], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  return zipBytes;
}

export function buildCursorCopyPrompt(pack: CursorConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  for (const rule of pack.rules ?? []) {
    parts.push(`## Rule: ${rule.id} (${getCursorRulePath(rule.id)})\n\n\`\`\`markdown\n${compileCursorRuleMdc(rule).trim()}\n\`\`\``);
  }
  for (const item of pack.instructions ?? []) {
    parts.push(`## Instructions (AGENTS.md)\n\n${item.content.trim()}`);
  }
  if (pack.mcpServers?.length) {
    parts.push(`## MCP Config (.cursor/mcp.json)\n\n\`\`\`json\n${compileCursorMcpJson(pack.mcpServers).trim()}\n\`\`\``);
  }
  return parts.join('\n\n');
}

async function resolveParentAndName(
  root: DirectoryHandleLike,
  relativePath: string,
): Promise<{ dir: DirectoryHandleLike; fileName: string }> {
  const parts = relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) throw new Error(`Invalid relative path: ${relativePath}`);
  let dir = root;
  for (const seg of parts) dir = await dir.getDirectoryHandle(seg, { create: true });
  return { dir, fileName };
}

async function readExistingText(dir: DirectoryHandleLike, fileName: string): Promise<string | null> {
  try {
    const fh = await dir.getFileHandle(fileName, { create: false });
    return await (await fh.getFile()).text();
  } catch {
    return null;
  }
}

async function writeText(dir: DirectoryHandleLike, fileName: string, data: string): Promise<void> {
  const fh = await dir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(data);
  await writable.close();
}

export async function saveCursorPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: CursorConfigPack,
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  const maybeConfirm = async (relPath: string, existing: string | null): Promise<boolean> =>
    existing !== null && saveOpts.onConfirmOverwrite ? Boolean(await saveOpts.onConfirmOverwrite(relPath)) : true;

  for (const rule of pack.rules ?? []) {
    const relTarget = toArchiveRelativePath(getCursorRulePath(rule.id));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, compileCursorRuleMdc(rule));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.instructions?.length) {
    const relTarget = 'AGENTS.md';
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      let next = existing;
      for (const item of pack.instructions) next = mergeCursorInstructions(next, item);
      await writeText(dir, fileName, next ?? '');
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.mcpServers?.length) {
    const relTarget = toArchiveRelativePath(getCursorMcpConfigPath('project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, mergeCursorMcpJson(existing, pack.mcpServers));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  return { written, skipped, quarantined };
}
