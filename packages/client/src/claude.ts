import type {
  ClaudeConfigPack,
  ClaudeHooksConfig,
  ClaudeInlineAgentDef,
  ClaudeOutputStyleSpec,
  ClaudeRuleSpec,
  ClaudeSettingsScope,
  ClaudeSettingsSpec,
  ClaudeSubagentSpec,
  CompiledMcpConfig,
  McpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileClaudeInlineAgents,
  compileClaudeMcpAllowedTools,
  compileClaudeOutputStyleMarkdown,
  compileClaudeRuleMarkdown,
  compileClaudeSettings,
  compileClaudeSubagentMarkdown,
  compileMcpForAgent,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getClaudeOutputStylePath,
  getClaudeRulePath,
  getClaudeSettingsPath,
  getClaudeSubagentPath,
  isExecutableScriptPath,
  mergeClaudeMemory,
  mergeClaudeSettings,
  mergeMcpConfig,
  normalizeSafeRelativePath,
  scanClaudeHooks,
  validateClaudeMcpSpec,
  validateClaudeOutputStyle,
  validateClaudeRule,
  validateClaudeSettings,
  validateClaudeSubagent,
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

export function previewClaudeSettings(
  spec: ClaudeSettingsSpec,
  scope: ClaudeSettingsScope = 'project',
): { path: string; validation: ValidationResult; compiled: string } {
  return {
    path: getClaudeSettingsPath(scope),
    validation: validateClaudeSettings(spec),
    compiled: compileClaudeSettings(spec),
  };
}

export function previewClaudeHooks(hooks: ClaudeHooksConfig): { findings: RiskFinding[] } {
  return { findings: scanClaudeHooks(hooks) };
}

export function previewClaudeSubagent(spec: ClaudeSubagentSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
  inline: Record<string, ClaudeInlineAgentDef>;
} {
  return {
    path: getClaudeSubagentPath(spec.name, spec.scope ?? 'project'),
    validation: validateClaudeSubagent(spec),
    markdown: compileClaudeSubagentMarkdown(spec),
    inline: compileClaudeInlineAgents([spec]),
  };
}

export function previewClaudeRule(spec: ClaudeRuleSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getClaudeRulePath(spec.id, spec.scope ?? 'project'),
    validation: validateClaudeRule(spec),
    markdown: compileClaudeRuleMarkdown(spec),
  };
}

export function previewClaudeOutputStyle(spec: ClaudeOutputStyleSpec): {
  path: string;
  validation: ValidationResult;
  markdown: string;
} {
  return {
    path: getClaudeOutputStylePath(spec.name, spec.scope ?? 'project'),
    validation: validateClaudeOutputStyle(spec),
    markdown: compileClaudeOutputStyleMarkdown(spec),
  };
}

export function previewClaudeMcp(spec: McpServerSpec): {
  validation: ValidationResult;
  compiled: CompiledMcpConfig;
  allowedTools: string[];
} {
  return {
    validation: validateClaudeMcpSpec(spec),
    compiled: compileMcpForAgent(spec, 'claude'),
    allowedTools: compileClaudeMcpAllowedTools(spec),
  };
}

/**
 * Builds a complete, archive-safe `.claude/` export plan from a `ClaudeConfigPack`.
 * Multiple MCP servers are merged into a single `.mcp.json`, and multiple memory
 * entries targeting the same file are merged non-destructively.
 */
export function buildClaudeExportPlan(pack: ClaudeConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Claude Code Export', ''];

  if (pack.settings) {
    const target = toArchiveRelativePath(getClaudeSettingsPath(pack.settingsScope ?? 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileClaudeSettings(pack.settings)),
    });
    readmeLines.push(`- Settings -> \`${target}\``);
  }

  for (const agent of pack.subagents ?? []) {
    const target = toArchiveRelativePath(getClaudeSubagentPath(agent.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileClaudeSubagentMarkdown(agent)),
    });
    readmeLines.push(`- Subagent \`${agent.name}\` -> \`${target}\``);
  }

  for (const rule of pack.rules ?? []) {
    const target = toArchiveRelativePath(getClaudeRulePath(rule.id, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileClaudeRuleMarkdown(rule)),
    });
    readmeLines.push(`- Rule \`${rule.id}\` -> \`${target}\``);
  }

  for (const style of pack.outputStyles ?? []) {
    const target = toArchiveRelativePath(getClaudeOutputStylePath(style.name, 'project'));
    entries.push({
      relativePath: target,
      bytes: enc.encode(compileClaudeOutputStyleMarkdown(style)),
    });
    readmeLines.push(`- Output style \`${style.name}\` -> \`${target}\``);
  }

  if (pack.memory?.length) {
    const mergedByTarget = new Map<string, string>();
    for (const mem of pack.memory) {
      const target = toArchiveRelativePath(mem.target ?? 'CLAUDE.md');
      const prev = mergedByTarget.get(target) ?? null;
      mergedByTarget.set(target, mergeClaudeMemory(prev, mem));
    }
    for (const [target, content] of mergedByTarget.entries()) {
      entries.push({
        relativePath: target,
        bytes: enc.encode(content),
      });
      readmeLines.push(`- Memory -> \`${target}\``);
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('claude');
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
    let mcpJson: string | null = null;
    for (const spec of pack.mcpServers) {
      mcpJson = mergeMcpConfig(mcpJson, spec, 'claude');
      readmeLines.push(`- MCP \`${spec.name}\` -> \`.mcp.json\``);
    }
    if (mcpJson) {
      entries.push({
        relativePath: '.mcp.json',
        bytes: enc.encode(mcpJson),
      });
    }
  }

  entries.push({
    relativePath: 'AGENTLINK-README.md',
    bytes: enc.encode(`${readmeLines.join('\n')}\n`),
  });

  return entries;
}

export function downloadClaudePackZip(
  pack: ClaudeConfigPack,
  filename = 'agentlink-claude-pack.zip',
): Uint8Array {
  const entries = buildClaudeExportPlan(pack);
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

export function buildClaudeCopyPrompt(pack: ClaudeConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  if (pack.settings) {
    const target = getClaudeSettingsPath(pack.settingsScope ?? 'project');
    parts.push(`## Claude Settings (${target})\n\n\`\`\`json\n${compileClaudeSettings(pack.settings).trim()}\n\`\`\``);
  }
  for (const agent of pack.subagents ?? []) {
    parts.push(
      `## Subagent: ${agent.name} (${getClaudeSubagentPath(agent.name, 'project')})\n\n\`\`\`markdown\n${compileClaudeSubagentMarkdown(agent).trim()}\n\`\`\``,
    );
  }
  for (const rule of pack.rules ?? []) {
    parts.push(
      `## Rule: ${rule.id} (${getClaudeRulePath(rule.id, 'project')})\n\n\`\`\`markdown\n${compileClaudeRuleMarkdown(rule).trim()}\n\`\`\``,
    );
  }
  for (const style of pack.outputStyles ?? []) {
    parts.push(
      `## Output Style: ${style.name} (${getClaudeOutputStylePath(style.name, 'project')})\n\n\`\`\`markdown\n${compileClaudeOutputStyleMarkdown(style).trim()}\n\`\`\``,
    );
  }
  for (const mem of pack.memory ?? []) {
    parts.push(`## Memory (${mem.target ?? 'CLAUDE.md'})\n\n${mem.content.trim()}`);
  }
  for (const bundle of pack.skills ?? []) {
    const skillMd = bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
    if (skillMd) {
      parts.push(`## Skill: ${bundle.id}\n\n${decodeUtf8Fatal(decodeBase64Strict(skillMd.contentBase64)).trim()}`);
    }
  }
  if (pack.mcpServers?.length) {
    let mcpJson: string | null = null;
    for (const spec of pack.mcpServers) {
      mcpJson = mergeMcpConfig(mcpJson, spec, 'claude');
    }
    if (mcpJson) {
      parts.push(`## MCP Config (.mcp.json)\n\n\`\`\`json\n${mcpJson.trim()}\n\`\`\``);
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

/**
 * Saves a `ClaudeConfigPack` directly into a user-selected project folder via
 * the File System Access API. Non-destructively merges existing `settings.json`,
 * `CLAUDE.md`, and `.mcp.json` files and quarantines executable skill scripts
 * unless `saveOpts.allowScripts` is true.
 */
export async function saveClaudePackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: ClaudeConfigPack,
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

  if (pack.settings) {
    const relTarget = toArchiveRelativePath(getClaudeSettingsPath(pack.settingsScope ?? 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, mergeClaudeSettings(existing, pack.settings));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const agent of pack.subagents ?? []) {
    const relTarget = toArchiveRelativePath(getClaudeSubagentPath(agent.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileClaudeSubagentMarkdown(agent));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const rule of pack.rules ?? []) {
    const relTarget = toArchiveRelativePath(getClaudeRulePath(rule.id, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileClaudeRuleMarkdown(rule));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  for (const style of pack.outputStyles ?? []) {
    const relTarget = toArchiveRelativePath(getClaudeOutputStylePath(style.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeTextOrBytes(dir, fileName, compileClaudeOutputStyleMarkdown(style));
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  if (pack.memory?.length) {
    const grouped = new Map<string, typeof pack.memory>();
    for (const mem of pack.memory) {
      const target = toArchiveRelativePath(mem.target ?? 'CLAUDE.md');
      const list = grouped.get(target) ?? [];
      list.push(mem);
      grouped.set(target, list);
    }
    for (const [relTarget, mems] of grouped.entries()) {
      const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
      const existing = await readExistingText(dir, fileName);
      if (await maybeConfirm(relTarget, existing)) {
        let next = existing;
        for (const mem of mems) {
          next = mergeClaudeMemory(next, mem);
        }
        await writeTextOrBytes(dir, fileName, next ?? '');
        written.push(relTarget);
      } else {
        skipped.push(relTarget);
      }
    }
  }

  if (pack.skills?.length) {
    const skillPaths = getAgentSkillPaths('claude');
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
    const relTarget = '.mcp.json';
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      let next = existing;
      for (const spec of pack.mcpServers) {
        next = mergeMcpConfig(next, spec, 'claude');
      }
      await writeTextOrBytes(dir, fileName, next ?? '');
      written.push(relTarget);
    } else {
      skipped.push(relTarget);
    }
  }

  return { written, skipped, quarantined };
}
