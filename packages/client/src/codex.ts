import type {
  CodexConfigPack,
  CodexConfigScope,
  CodexConfigSpec,
  CodexExecRuleSpec,
  CodexMcpServerSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileCodexConfigToml,
  compileCodexExecRule,
  compileCodexMcpToml,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getCodexConfigPath,
  getCodexExecRulePath,
  isExecutableScriptPath,
  mergeCodexAgentsMd,
  mergeCodexConfigToml,
  normalizeSafeRelativePath,
  validateCodexConfig,
  validateCodexExecRule,
  validateCodexMcpSpec,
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
  if (!safe) {
    throw new Error(`Unsafe archive path '${rawPath}'`);
  }
  return safe;
}

export function previewCodexConfig(
  spec: CodexConfigSpec,
  scope: CodexConfigScope = 'project',
  profileName?: string,
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getCodexConfigPath(scope, profileName),
    validation: validateCodexConfig(spec),
    compiled: compileCodexConfigToml(spec),
  };
}

export function previewCodexMcp(spec: CodexMcpServerSpec): {
  validation: ValidationResult;
  compiled: string;
} {
  return {
    validation: validateCodexMcpSpec(spec),
    compiled: compileCodexMcpToml(spec),
  };
}

export function previewCodexExecRule(spec: CodexExecRuleSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getCodexExecRulePath(spec.id, spec.scope ?? 'project'),
    validation: validateCodexExecRule(spec),
    compiled: compileCodexExecRule(spec),
  };
}

function mergePackConfig(pack: CodexConfigPack): CodexConfigSpec | null {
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

/**
 * Builds an archive-safe `.codex/` export plan from a `CodexConfigPack`.
 */
export function buildCodexExportPlan(pack: CodexConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Codex Export', ''];

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const target = toArchiveRelativePath(
      getCodexConfigPath(pack.configScope ?? 'project', pack.profileName),
    );
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileCodexConfigToml(mergedConfig)),
    });
    readmeLines.push(`- Config -> \`${target}\``);
  }

  for (const rule of pack.execRules ?? []) {
    const target = toArchiveRelativePath(getCodexExecRulePath(rule.id, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileCodexExecRule(rule)),
    });
    readmeLines.push(`- Exec rule \`${rule.id}\` -> \`${target}\``);
  }

  if (pack.agentsMd?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.agentsMd) {
      const target = toArchiveRelativePath(item.target ?? 'AGENTS.md');
      grouped.set(target, mergeCodexAgentsMd(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({
        relativePath: target,
        bytes: enc.encode(content),
      });
      readmeLines.push(`- Instructions -> \`${target}\``);
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('codex');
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

export function downloadCodexPackZip(
  pack: CodexConfigPack,
  filename = 'agentlink-codex-pack.zip',
): Uint8Array {
  const entries = buildCodexExportPlan(pack);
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

export function buildCodexCopyPrompt(pack: CodexConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  const mergedConfig = mergePackConfig(pack);
  if (mergedConfig) {
    const target = getCodexConfigPath(pack.configScope ?? 'project', pack.profileName);
    parts.push(`## Codex Config (${target})\n\n\`\`\`toml\n${compileCodexConfigToml(mergedConfig).trim()}\n\`\`\``);
  }
  for (const rule of pack.execRules ?? []) {
    parts.push(
      `## Exec Rule: ${rule.id} (${getCodexExecRulePath(rule.id, 'project')})\n\n\`\`\`starlark\n${compileCodexExecRule(rule).trim()}\n\`\`\``,
    );
  }
  for (const item of pack.agentsMd ?? []) {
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

export async function saveCodexPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: CodexConfigPack,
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
    const relTarget = toArchiveRelativePath(
      getCodexConfigPath(pack.configScope ?? 'project', pack.profileName),
    );
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeCodexConfigToml(existing, mergedConfig));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const rule of pack.execRules ?? []) {
    const relTarget = toArchiveRelativePath(getCodexExecRulePath(rule.id, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileCodexExecRule(rule));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.agentsMd?.length) {
    const grouped = new Map<string, typeof pack.agentsMd>();
    for (const item of pack.agentsMd) {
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
          next = mergeCodexAgentsMd(next, item);
        }
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('codex');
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
