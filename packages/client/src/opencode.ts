import type {
  OpenCodeAgentSpec,
  OpenCodeCommandSpec,
  OpenCodeConfigPack,
  OpenCodeConfigScope,
  OpenCodeConfigSpec,
  OpenCodeMcpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileOpenCodeAgentMarkdown,
  compileOpenCodeCommandMarkdown,
  compileOpenCodeConfig,
  compileOpenCodeMcpEntry,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getOpenCodeAgentPath,
  getOpenCodeCommandPath,
  getOpenCodeConfigPath,
  isExecutableScriptPath,
  mergeOpenCodeConfig,
  mergeOpenCodeInstructions,
  normalizeSafeRelativePath,
  validateOpenCodeAgent,
  validateOpenCodeCommand,
  validateOpenCodeConfig,
  validateOpenCodeMcpSpec,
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

export function previewOpenCodeConfig(
  spec: OpenCodeConfigSpec,
  scope: OpenCodeConfigScope = 'project',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getOpenCodeConfigPath(scope),
    validation: validateOpenCodeConfig(spec),
    compiled: compileOpenCodeConfig(spec),
  };
}

export function previewOpenCodeAgent(spec: OpenCodeAgentSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getOpenCodeAgentPath(spec.name, spec.scope ?? 'project'),
    validation: validateOpenCodeAgent(spec),
    markdown: compileOpenCodeAgentMarkdown(spec),
  };
}

export function previewOpenCodeCommand(spec: OpenCodeCommandSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getOpenCodeCommandPath(spec.name, spec.scope ?? 'project'),
    validation: validateOpenCodeCommand(spec),
    markdown: compileOpenCodeCommandMarkdown(spec),
  };
}

export function previewOpenCodeMcp(spec: OpenCodeMcpServerSpec): {
  validation: ValidationResult;
  entry: Record<string, unknown>;
} {
  return {
    validation: validateOpenCodeMcpSpec(spec),
    entry: compileOpenCodeMcpEntry(spec),
  };
}

function mergePackConfig(pack: OpenCodeConfigPack): OpenCodeConfigSpec | null {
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

export function buildOpenCodeExportPlan(pack: OpenCodeConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink OpenCode Export', ''];

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const target = toArchiveRelativePath(getOpenCodeConfigPath(pack.configScope ?? 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileOpenCodeConfig(mergedConfig)),
    });
    readmeLines.push(`- Config -> \`${target}\``);
  }

  for (const agent of pack.agents ?? []) {
    const target = toArchiveRelativePath(getOpenCodeAgentPath(agent.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileOpenCodeAgentMarkdown(agent)),
    });
    readmeLines.push(`- Agent \`${agent.name}\` -> \`${target}\``);
  }

  for (const cmd of pack.commands ?? []) {
    const target = toArchiveRelativePath(getOpenCodeCommandPath(cmd.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileOpenCodeCommandMarkdown(cmd)),
    });
    readmeLines.push(`- Command \`${cmd.name}\` -> \`${target}\``);
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, mergeOpenCodeInstructions(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({ relativePath: target, bytes: enc.encode(content) });
      readmeLines.push(`- Instructions -> \`${target}\``);
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('opencode');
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

export function downloadOpenCodePackZip(
  pack: OpenCodeConfigPack,
  filename = 'agentlink-opencode-pack.zip',
): Uint8Array {
  const entries = buildOpenCodeExportPlan(pack);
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

export function buildOpenCodeCopyPrompt(pack: OpenCodeConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const target = getOpenCodeConfigPath(pack.configScope ?? 'project');
    parts.push(`## OpenCode Config (${target})\n\n\`\`\`json\n${compileOpenCodeConfig(mergedConfig).trim()}\n\`\`\``);
  }
  for (const agent of pack.agents ?? []) {
    parts.push(
      `## Agent: ${agent.name} (${getOpenCodeAgentPath(agent.name, 'project')})\n\n\`\`\`markdown\n${compileOpenCodeAgentMarkdown(agent).trim()}\n\`\`\``,
    );
  }
  for (const cmd of pack.commands ?? []) {
    parts.push(
      `## Command: ${cmd.name} (${getOpenCodeCommandPath(cmd.name, 'project')})\n\n\`\`\`markdown\n${compileOpenCodeCommandMarkdown(cmd).trim()}\n\`\`\``,
    );
  }
  for (const item of pack.instructions ?? []) {
    parts.push(`## Instructions (${item.target ?? 'AGENTS.md'})\n\n${item.content.trim()}`);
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

export async function saveOpenCodePackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: OpenCodeConfigPack,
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

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const relTarget = toArchiveRelativePath(getOpenCodeConfigPath(pack.configScope ?? 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeOpenCodeConfig(existing, mergedConfig));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const agent of pack.agents ?? []) {
    const relTarget = toArchiveRelativePath(getOpenCodeAgentPath(agent.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileOpenCodeAgentMarkdown(agent));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const cmd of pack.commands ?? []) {
    const relTarget = toArchiveRelativePath(getOpenCodeCommandPath(cmd.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileOpenCodeCommandMarkdown(cmd));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, typeof pack.instructions>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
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
          next = mergeOpenCodeInstructions(next, item);
        }
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('opencode');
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
