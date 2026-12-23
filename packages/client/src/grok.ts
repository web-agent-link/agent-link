import type {
  GrokConfigPack,
  GrokConfigSpec,
  GrokHookFileSpec,
  GrokMcpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileGrokConfigToml,
  compileGrokHookFileJson,
  compileGrokMcpToml,
  getGrokConfigPath,
  getGrokHookPath,
  mergeGrokConfigToml,
  mergeGrokInstructions,
  normalizeSafeRelativePath,
  validateGrokConfig,
  validateGrokHookFile,
  validateGrokMcpSpec,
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

export function previewGrokConfig(spec: GrokConfigSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getGrokConfigPath(),
    validation: validateGrokConfig(spec),
    compiled: compileGrokConfigToml(spec),
  };
}

export function previewGrokHookFile(spec: GrokHookFileSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getGrokHookPath(spec.id, spec.scope ?? 'project'),
    validation: validateGrokHookFile(spec),
    compiled: compileGrokHookFileJson(spec),
  };
}

export function previewGrokMcp(spec: GrokMcpServerSpec): {
  validation: ValidationResult;
  compiled: string;
} {
  return {
    validation: validateGrokMcpSpec(spec),
    compiled: compileGrokMcpToml(spec),
  };
}

function mergePackConfig(pack: GrokConfigPack): GrokConfigSpec | null {
  if (!pack.config && !pack.mcpServers?.length) return null;
  const combinedMcp = [
    ...(pack.config?.mcpServers ?? []),
    ...(pack.mcpServers ?? []),
  ];
  return {
    ...(pack.config ?? {}),
    ...(combinedMcp.length > 0 ? { mcpServers: combinedMcp } : {}),
  };
}

export function buildGrokExportPlan(pack: GrokConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Grok Build Export', ''];

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const target = toArchiveRelativePath(getGrokConfigPath());
    entries.push({ relativePath: target, bytes: enc.encode(compileGrokConfigToml(mergedConfig)) });
    readmeLines.push(`- Config -> \`${target}\``);
  }

  for (const hook of pack.hooks ?? []) {
    const target = toArchiveRelativePath(getGrokHookPath(hook.id, 'project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileGrokHookFileJson(hook)) });
    readmeLines.push(`- Hook \`${hook.id}\` -> \`${target}\``);
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, mergeGrokInstructions(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({ relativePath: target, bytes: enc.encode(content) });
      readmeLines.push(`- Instructions -> \`${target}\``);
    }
  }

  entries.push({ relativePath: 'AGENTLINK-README.md', bytes: enc.encode(`${readmeLines.join('\n')}\n`) });
  return entries;
}

export function downloadGrokPackZip(
  pack: GrokConfigPack,
  filename = 'agentlink-grok-pack.zip',
): Uint8Array {
  const zipBytes = createZipArchive(buildGrokExportPlan(pack));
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

export function buildGrokCopyPrompt(pack: GrokConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    parts.push(`## Grok Config (${getGrokConfigPath()})\n\n\`\`\`toml\n${compileGrokConfigToml(mergedConfig).trim()}\n\`\`\``);
  }
  for (const hook of pack.hooks ?? []) {
    parts.push(`## Hook: ${hook.id} (${getGrokHookPath(hook.id, 'project')})\n\n\`\`\`json\n${compileGrokHookFileJson(hook).trim()}\n\`\`\``);
  }
  for (const item of pack.instructions ?? []) {
    parts.push(`## Instructions (${item.target ?? 'AGENTS.md'})\n\n${item.content.trim()}`);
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

export async function saveGrokPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: GrokConfigPack,
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  const maybeConfirm = async (relPath: string, existing: string | null): Promise<boolean> =>
    existing !== null && saveOpts.onConfirmOverwrite ? Boolean(await saveOpts.onConfirmOverwrite(relPath)) : true;

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const relTarget = toArchiveRelativePath(getGrokConfigPath());
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, mergeGrokConfigToml(existing, mergedConfig));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  for (const hook of pack.hooks ?? []) {
    const relTarget = toArchiveRelativePath(getGrokHookPath(hook.id, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, compileGrokHookFileJson(hook));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, typeof pack.instructions>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, [...(grouped.get(target) ?? []), item]);
    }
    for (const [relTarget, items] of grouped.entries()) {
      const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
      const existing = await readExistingText(dir, fileName);
      if (await maybeConfirm(relTarget, existing)) {
        let next = existing;
        for (const item of items) next = mergeGrokInstructions(next, item);
        await writeText(dir, fileName, next ?? '');
        written.push(relTarget);
      } else skipped.push(relTarget);
    }
  }

  return { written, skipped, quarantined };
}
