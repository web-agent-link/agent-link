import type {
  GeminiCommandSpec,
  GeminiConfigPack,
  GeminiExtensionManifest,
  GeminiHooksConfig,
  GeminiSettingsScope,
  GeminiSettingsSpec,
  GeminiSubagentSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileGeminiCommandToml,
  compileGeminiExtensionManifest,
  compileGeminiSettings,
  compileGeminiSubagentMarkdown,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getGeminiCommandPath,
  getGeminiSettingsPath,
  getGeminiSubagentPath,
  isExecutableScriptPath,
  mergeGeminiMemory,
  mergeGeminiSettings,
  normalizeSafeRelativePath,
  scanGeminiHooks,
  validateGeminiCommand,
  validateGeminiExtensionManifest,
  validateGeminiSettings,
  validateGeminiSubagent,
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

export function previewGeminiSettings(
  spec: GeminiSettingsSpec,
  scope: GeminiSettingsScope = 'project',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getGeminiSettingsPath(scope),
    validation: validateGeminiSettings(spec),
    compiled: compileGeminiSettings(spec),
  };
}

export function previewGeminiCommand(spec: GeminiCommandSpec): {
  path: string;
  validation: ValidationResult;
  toml: string;
} {
  return {
    path: getGeminiCommandPath(spec.name, spec.scope ?? 'project'),
    validation: validateGeminiCommand(spec),
    toml: compileGeminiCommandToml(spec),
  };
}

export function previewGeminiHooks(hooks: GeminiHooksConfig): { findings: RiskFinding[] } {
  return { findings: scanGeminiHooks(hooks) };
}

export function previewGeminiSubagent(spec: GeminiSubagentSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getGeminiSubagentPath(spec.name, spec.scope ?? 'project'),
    validation: validateGeminiSubagent(spec),
    markdown: compileGeminiSubagentMarkdown(spec),
  };
}

export function previewGeminiExtension(manifest: GeminiExtensionManifest): {
  validation: ValidationResult;
  compiled: string;
} {
  return {
    validation: validateGeminiExtensionManifest(manifest),
    compiled: compileGeminiExtensionManifest(manifest),
  };
}

function mergePackSettings(pack: GeminiConfigPack): GeminiSettingsSpec | null {
  if (!pack.settings && !pack.mcpServers?.length) return null;
  const combinedMcp = [
    ...(pack.settings?.mcpServers ?? []),
    ...(pack.mcpServers ?? []),
  ];
  return {
    ...(pack.settings ?? {}),
    ...(combinedMcp.length > 0 ? { mcpServers: combinedMcp } : {}),
  };
}

export function buildGeminiExportPlan(pack: GeminiConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Gemini CLI Export', ''];

  const mergedSettings = mergePackSettings(pack);
  if (mergedSettings) {
    const target = toArchiveRelativePath(getGeminiSettingsPath(pack.settingsScope ?? 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileGeminiSettings(mergedSettings)),
    });
    readmeLines.push(`- Settings -> \`${target}\``);
  }

  for (const cmd of pack.commands ?? []) {
    const target = toArchiveRelativePath(getGeminiCommandPath(cmd.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileGeminiCommandToml(cmd)),
    });
    readmeLines.push(`- Command \`/${cmd.name}\` -> \`${target}\``);
  }

  for (const agent of pack.subagents ?? []) {
    const target = toArchiveRelativePath(getGeminiSubagentPath(agent.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileGeminiSubagentMarkdown(agent)),
    });
    readmeLines.push(`- Subagent \`${agent.name}\` -> \`${target}\``);
  }

  if (pack.memory?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.memory) {
      const target = toArchiveRelativePath(item.target ?? 'GEMINI.md');
      grouped.set(target, mergeGeminiMemory(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({ relativePath: target, bytes: enc.encode(content) });
      readmeLines.push(`- Memory -> \`${target}\``);
    }
  }

  if (pack.extensionManifest) {
    entries.push({
      relativePath: 'gemini-extension.json',
      bytes: enc.encode(compileGeminiExtensionManifest(pack.extensionManifest)),
    });
    readmeLines.push('- Extension manifest -> `gemini-extension.json`');
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('gemini');
    if (skillPaths) {
      for (const bundle of pack.skills) {
        for (const file of bundle.files) {
          const safeRel = normalizeSafeRelativePath(file.path);
          if (!safeRel) {
            throw new Error(`Unsafe file path in skill bundle '${bundle.id}': '${file.path}'`);
          }
          entries.push({
            relativePath: `${skillPaths.projectDir}/${bundle.id}/${safeRel}`,
            bytes: decodeBase64Strict(file.contentBase64),
            isScript: isExecutableScriptPath(safeRel),
          });
        }
        readmeLines.push(`- Skill \`${bundle.id}\` -> \`${skillPaths.projectDir}/${bundle.id}/\``);
      }
    }
  }

  entries.push({
    relativePath: 'AGENTLINK-README.md',
    bytes: enc.encode(`${readmeLines.join('\n')}\n`),
  });

  return entries;
}

export function downloadGeminiPackZip(
  pack: GeminiConfigPack,
  filename = 'agentlink-gemini-pack.zip',
): Uint8Array {
  const entries = buildGeminiExportPlan(pack);
  const zipBytes = createZipArchive(entries);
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

export function buildGeminiCopyPrompt(pack: GeminiConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  const mergedSettings = mergePackSettings(pack);
  if (mergedSettings) {
    const target = getGeminiSettingsPath(pack.settingsScope ?? 'project');
    parts.push(`## Gemini Settings (${target})\n\n\`\`\`json\n${compileGeminiSettings(mergedSettings).trim()}\n\`\`\``);
  }
  for (const cmd of pack.commands ?? []) {
    parts.push(
      `## Command: /${cmd.name} (${getGeminiCommandPath(cmd.name, 'project')})\n\n\`\`\`toml\n${compileGeminiCommandToml(cmd).trim()}\n\`\`\``,
    );
  }
  for (const agent of pack.subagents ?? []) {
    parts.push(
      `## Subagent: ${agent.name} (${getGeminiSubagentPath(agent.name, 'project')})\n\n\`\`\`markdown\n${compileGeminiSubagentMarkdown(agent).trim()}\n\`\`\``,
    );
  }
  for (const item of pack.memory ?? []) {
    parts.push(`## Memory (${item.target ?? 'GEMINI.md'})\n\n${item.content.trim()}`);
  }
  if (pack.extensionManifest) {
    parts.push(`## Extension Manifest (gemini-extension.json)\n\n\`\`\`json\n${compileGeminiExtensionManifest(pack.extensionManifest).trim()}\n\`\`\``);
  }
  for (const bundle of pack.skills ?? []) {
    const skillMd = bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
    if (skillMd) {
      parts.push(`## Skill: ${bundle.id}\n\n${decodeUtf8Fatal(decodeBase64Strict(skillMd.contentBase64)).trim()}`);
    }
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
    const file = await fh.getFile();
    return await file.text();
  } catch {
    return null;
  }
}

async function writeTextOrBytes(
  dir: DirectoryHandleLike,
  fileName: string,
  data: string | Uint8Array,
): Promise<void> {
  const fh = await dir.getFileHandle(fileName, { create: true });
  const writable = await fh.createWritable();
  await writable.write(data);
  await writable.close();
}

export async function saveGeminiPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: GeminiConfigPack,
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  const maybeConfirm = async (relPath: string, existing: string | null): Promise<boolean> => {
    if (existing !== null && saveOpts.onConfirmOverwrite) {
      return Boolean(await saveOpts.onConfirmOverwrite(relPath));
    }
    return true;
  };

  const mergedSettings = mergePackSettings(pack);
  if (mergedSettings) {
    const relTarget = toArchiveRelativePath(getGeminiSettingsPath(pack.settingsScope ?? 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeGeminiSettings(existing, mergedSettings));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const cmd of pack.commands ?? []) {
    const relTarget = toArchiveRelativePath(getGeminiCommandPath(cmd.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileGeminiCommandToml(cmd));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const agent of pack.subagents ?? []) {
    const relTarget = toArchiveRelativePath(getGeminiSubagentPath(agent.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileGeminiSubagentMarkdown(agent));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.memory?.length) {
    const grouped = new Map<string, typeof pack.memory>();
    for (const item of pack.memory) {
      const target = toArchiveRelativePath(item.target ?? 'GEMINI.md');
      const list = grouped.get(target) ?? [];
      list.push(item);
      grouped.set(target, list);
    }
    for (const [relTarget, items] of grouped.entries()) {
      const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
      const existing = await readExistingText(dir, fileName);
      if (await maybeConfirm(relTarget, existing)) {
        let next = existing;
        for (const item of items) {
          next = mergeGeminiMemory(next, item);
        }
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.extensionManifest) {
    const relTarget = 'gemini-extension.json';
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileGeminiExtensionManifest(pack.extensionManifest));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('gemini');
    if (skillPaths) {
      for (const bundle of pack.skills) {
        for (const file of bundle.files) {
          const safeRel = normalizeSafeRelativePath(file.path);
          if (!safeRel) throw new Error(`Unsafe file path in skill bundle '${bundle.id}': '${file.path}'`);
          const relTarget = `${skillPaths.projectDir}/${bundle.id}/${safeRel}`;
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
  }

  return { written, skipped, quarantined };
}
