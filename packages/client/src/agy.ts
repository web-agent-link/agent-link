import type {
  AgyConfigPack,
  AgyMcpScope,
  AgyRuleSpec,
  McpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileAgyMcpJson,
  compileAgyRuleMarkdown,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgyMcpConfigPath,
  getAgyRulePath,
  isExecutableScriptPath,
  mergeAgyMcpJson,
  mergeAgyMemory,
  normalizeSafeRelativePath,
  validateAgyMcpSpec,
  validateAgyRule,
} from '@web-agent-link/core-engine';
import {
  createZipArchive,
  type DirectoryHandleLike,
  type ExportFileEntry,
  type SaveToDirectoryOptions,
  type SaveToDirectoryResult,
} from './fallback.js';

const AGY_PROJECT_SKILLS_DIR = '.agents/skills';

function toArchiveRelativePath(rawPath: string): string {
  const withoutHome = rawPath.replace(/^~[\\/]/, '');
  const safe = normalizeSafeRelativePath(withoutHome);
  if (!safe) throw new Error(`Unsafe archive path '${rawPath}'`);
  return safe;
}

export function previewAgyMcp(
  spec: McpServerSpec,
  scope: AgyMcpScope = 'project',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getAgyMcpConfigPath(scope),
    validation: validateAgyMcpSpec(spec),
    compiled: compileAgyMcpJson([spec]),
  };
}

export function previewAgyRule(spec: AgyRuleSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getAgyRulePath(spec.id, spec.scope ?? 'project'),
    validation: validateAgyRule(spec),
    markdown: compileAgyRuleMarkdown(spec),
  };
}

export function buildAgyExportPlan(pack: AgyConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Antigravity (`agy`) Export', ''];

  for (const rule of pack.rules ?? []) {
    const target = toArchiveRelativePath(getAgyRulePath(rule.id, 'project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileAgyRuleMarkdown(rule)) });
    readmeLines.push(`- Rule \`${rule.id}\` -> \`${target}\``);
  }

  if (pack.memory?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.memory) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, mergeAgyMemory(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({ relativePath: target, bytes: enc.encode(content) });
      readmeLines.push(`- Memory -> \`${target}\``);
    }
  }

  if (pack.skills?.length) {
    for (const bundle of pack.skills) {
      for (const file of bundle.files) {
        const safeRel = normalizeSafeRelativePath(file.path);
        if (!safeRel) throw new Error(`Unsafe file path in skill bundle '${bundle.id}': '${file.path}'`);
        entries.push({
          relativePath: `${AGY_PROJECT_SKILLS_DIR}/${bundle.id}/${safeRel}`,
          bytes: decodeBase64Strict(file.contentBase64),
          isScript: isExecutableScriptPath(safeRel),
        });
      }
      readmeLines.push(`- Skill \`${bundle.id}\` -> \`${AGY_PROJECT_SKILLS_DIR}/${bundle.id}/\``);
    }
  }

  if (pack.mcpServers?.length) {
    const target = toArchiveRelativePath(getAgyMcpConfigPath('project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileAgyMcpJson(pack.mcpServers)) });
    readmeLines.push(`- MCP servers -> \`${target}\``);
  }

  entries.push({ relativePath: 'AGENTLINK-README.md', bytes: enc.encode(`${readmeLines.join('\n')}\n`) });
  return entries;
}

export function downloadAgyPackZip(
  pack: AgyConfigPack,
  filename = 'agentlink-agy-pack.zip',
): Uint8Array {
  const zipBytes = createZipArchive(buildAgyExportPlan(pack));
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

export function buildAgyCopyPrompt(pack: AgyConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  for (const rule of pack.rules ?? []) {
    parts.push(`## Rule: ${rule.id} (${getAgyRulePath(rule.id, 'project')})\n\n${compileAgyRuleMarkdown(rule).trim()}`);
  }
  for (const item of pack.memory ?? []) {
    parts.push(`## Memory (${item.target ?? 'AGENTS.md'})\n\n${item.content.trim()}`);
  }
  for (const bundle of pack.skills ?? []) {
    const skillMd = bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
    if (skillMd) {
      parts.push(`## Skill: ${bundle.id}\n\n${decodeUtf8Fatal(decodeBase64Strict(skillMd.contentBase64)).trim()}`);
    }
  }
  if (pack.mcpServers?.length) {
    parts.push(`## MCP Config (.agents/mcp_config.json)\n\n\`\`\`json\n${compileAgyMcpJson(pack.mcpServers).trim()}\n\`\`\``);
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
  for (const seg of parts) {
    dir = await dir.getDirectoryHandle(seg, { create: true });
  }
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

async function writeTextOrBytes(dir: DirectoryHandleLike, fileName: string, data: string | Uint8Array): Promise<void> {
  const fh = await dir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(data);
  await writable.close();
}

export async function saveAgyPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: AgyConfigPack,
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  const maybeConfirm = async (relPath: string, existing: string | null): Promise<boolean> =>
    existing !== null && saveOpts.onConfirmOverwrite ? Boolean(await saveOpts.onConfirmOverwrite(relPath)) : true;

  for (const rule of pack.rules ?? []) {
    const relTarget = toArchiveRelativePath(getAgyRulePath(rule.id, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileAgyRuleMarkdown(rule));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.memory?.length) {
    const grouped = new Map<string, typeof pack.memory>();
    for (const item of pack.memory) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, [...(grouped.get(target) ?? []), item]);
    }
    for (const [relTarget, items] of grouped.entries()) {
      const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
      const existing = await readExistingText(dir, fileName);
      if (await maybeConfirm(relTarget, existing)) {
        let next = existing;
        for (const item of items) next = mergeAgyMemory(next, item);
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.skills?.length) {
    for (const bundle of pack.skills) {
      for (const file of bundle.files) {
        const safeRel = normalizeSafeRelativePath(file.path);
        if (!safeRel) throw new Error(`Unsafe file path in skill bundle '${bundle.id}': '${file.path}'`);
        const relTarget = `${AGY_PROJECT_SKILLS_DIR}/${bundle.id}/${safeRel}`;
        if (isExecutableScriptPath(safeRel) && !saveOpts.allowScripts) {
          quarantined.push(relTarget);
          continue;
        }
        const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
        const existing = await readExistingText(dir, fileName);
        if (await maybeConfirm(relTarget, existing)) {
          await writeTextOrBytes(dir, fileName, decodeBase64Strict(file.contentBase64));
          written.push(relTarget);
        } else {
          skipped.push(relTarget);
        }
      }
    }
  }

  if (pack.mcpServers?.length) {
    const relTarget = toArchiveRelativePath(getAgyMcpConfigPath('project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeAgyMcpJson(existing, pack.mcpServers));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  return { written, skipped, quarantined };
}
