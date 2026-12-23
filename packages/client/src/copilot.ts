import type {
  CopilotConfigPack,
  CopilotCustomAgentSpec,
  CopilotHookSpec,
  CopilotMcpScope,
  McpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileCopilotCustomAgentMarkdown,
  compileCopilotMcpJson,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getCopilotAgentPath,
  getCopilotMcpConfigPath,
  isExecutableScriptPath,
  mergeCopilotInstructions,
  mergeCopilotMcpJson,
  normalizeSafeRelativePath,
  scanCopilotHooks,
  scanCopilotToolRules,
  validateCopilotCustomAgent,
  validateCopilotMcpSpec,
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

export function previewCopilotAgent(spec: CopilotCustomAgentSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getCopilotAgentPath(spec.name, spec.scope ?? 'project'),
    validation: validateCopilotCustomAgent(spec),
    markdown: compileCopilotCustomAgentMarkdown(spec),
  };
}

export function previewCopilotToolRules(options: {
  allowTools?: string[];
  denyTools?: string[];
  allowAll?: boolean;
}): { findings: RiskFinding[] } {
  return { findings: scanCopilotToolRules(options) };
}

export function previewCopilotHooks(hooks: CopilotHookSpec[]): { findings: RiskFinding[] } {
  return { findings: scanCopilotHooks(hooks) };
}

export function previewCopilotMcp(
  spec: McpServerSpec,
  scope: CopilotMcpScope = 'github',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getCopilotMcpConfigPath(scope),
    validation: validateCopilotMcpSpec(spec),
    compiled: compileCopilotMcpJson([spec]),
  };
}

export function buildCopilotExportPlan(pack: CopilotConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink GitHub Copilot Export', ''];

  for (const agent of pack.customAgents ?? []) {
    const target = toArchiveRelativePath(getCopilotAgentPath(agent.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileCopilotCustomAgentMarkdown(agent)),
    });
    readmeLines.push(`- Custom agent \`${agent.name}\` -> \`${target}\``);
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, string>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? '.github/copilot-instructions.md');
      grouped.set(target, mergeCopilotInstructions(grouped.get(target) ?? null, item));
    }
    for (const [target, content] of grouped.entries()) {
      entries.push({ relativePath: target, bytes: enc.encode(content) });
      readmeLines.push(`- Instructions -> \`${target}\``);
    }
  }

  if (pack.hooks?.length) {
    entries.push({
      relativePath: '.github/copilot-hooks.json',
      bytes: enc.encode(`${JSON.stringify({ hooks: pack.hooks }, null, 2)}\n`),
    });
    readmeLines.push(`- Hooks -> \`.github/copilot-hooks.json\``);
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('copilot');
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

  if (pack.mcpServers?.length) {
    const scope = pack.mcpScope ?? 'github';
    const target = toArchiveRelativePath(getCopilotMcpConfigPath(scope === 'global' ? 'github' : scope));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileCopilotMcpJson(pack.mcpServers)),
    });
    readmeLines.push(`- MCP servers -> \`${target}\``);
  }

  entries.push({
    relativePath: 'AGENTLINK-README.md',
    bytes: enc.encode(`${readmeLines.join('\n')}\n`),
  });

  return entries;
}

export function downloadCopilotPackZip(
  pack: CopilotConfigPack,
  filename = 'agentlink-copilot-pack.zip',
): Uint8Array {
  const entries = buildCopilotExportPlan(pack);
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

export function buildCopilotCopyPrompt(pack: CopilotConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  for (const agent of pack.customAgents ?? []) {
    parts.push(
      `## Custom Agent: ${agent.name} (${getCopilotAgentPath(agent.name, 'project')})\n\n\`\`\`markdown\n${compileCopilotCustomAgentMarkdown(agent).trim()}\n\`\`\``,
    );
  }
  for (const item of pack.instructions ?? []) {
    parts.push(`## Instructions (${item.target ?? '.github/copilot-instructions.md'})\n\n${item.content.trim()}`);
  }
  for (const bundle of pack.skills ?? []) {
    const skillMd = bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
    if (skillMd) {
      parts.push(`## Skill: ${bundle.id}\n\n${decodeUtf8Fatal(decodeBase64Strict(skillMd.contentBase64)).trim()}`);
    }
  }
  if (pack.mcpServers?.length) {
    const scope = pack.mcpScope ?? 'github';
    parts.push(
      `## MCP Config (${getCopilotMcpConfigPath(scope === 'global' ? 'github' : scope)})\n\n\`\`\`json\n${compileCopilotMcpJson(pack.mcpServers).trim()}\n\`\`\``,
    );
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

export async function saveCopilotPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: CopilotConfigPack,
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

  for (const agent of pack.customAgents ?? []) {
    const relTarget = toArchiveRelativePath(getCopilotAgentPath(agent.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileCopilotCustomAgentMarkdown(agent));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.instructions?.length) {
    const grouped = new Map<string, typeof pack.instructions>();
    for (const item of pack.instructions) {
      const target = toArchiveRelativePath(item.target ?? '.github/copilot-instructions.md');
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
          next = mergeCopilotInstructions(next, item);
        }
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.hooks?.length) {
    const relTarget = '.github/copilot-hooks.json';
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, `${JSON.stringify({ hooks: pack.hooks }, null, 2)}\n`);
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('copilot');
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

  if (pack.mcpServers?.length) {
    const scope = pack.mcpScope ?? 'github';
    const relTarget = toArchiveRelativePath(getCopilotMcpConfigPath(scope === 'global' ? 'github' : scope));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeCopilotMcpJson(existing, pack.mcpServers));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  return { written, skipped, quarantined };
}
