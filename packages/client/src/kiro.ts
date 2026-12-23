import type {
  KiroConfigPack,
  KiroCustomAgentSpec,
  KiroHookFileSpec,
  KiroMcpServerSpec,
  KiroSteeringSpec,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  compileKiroAgentJson,
  compileKiroHookFileJson,
  compileKiroMcpJson,
  getKiroAgentPath,
  getKiroHookPath,
  getKiroMcpConfigPath,
  getKiroSteeringPath,
  mergeKiroMcpJson,
  mergeKiroSteering,
  normalizeSafeRelativePath,
  validateKiroAgent,
  validateKiroHookFile,
  validateKiroMcpSpec,
  validateKiroSteering,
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

export function previewKiroAgent(spec: KiroCustomAgentSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getKiroAgentPath(spec.name, spec.scope ?? 'project'),
    validation: validateKiroAgent(spec),
    compiled: compileKiroAgentJson(spec),
  };
}

export function previewKiroSteering(spec: KiroSteeringSpec): {
  path: string;
  validation: ValidationResult;
} {
  return {
    path: getKiroSteeringPath(spec.id),
    validation: validateKiroSteering(spec),
  };
}

export function previewKiroHookFile(spec: KiroHookFileSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getKiroHookPath(spec.id, spec.scope ?? 'project'),
    validation: validateKiroHookFile(spec),
    compiled: compileKiroHookFileJson(spec),
  };
}

export function previewKiroMcp(spec: KiroMcpServerSpec): {
  path: string;
  validation: ValidationResult;
  compiled: string;
} {
  return {
    path: getKiroMcpConfigPath(),
    validation: validateKiroMcpSpec(spec),
    compiled: compileKiroMcpJson([spec]),
  };
}

export function buildKiroExportPlan(pack: KiroConfigPack): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = ['# AgentLink Kiro CLI Export', ''];

  for (const agent of pack.agents ?? []) {
    const target = toArchiveRelativePath(getKiroAgentPath(agent.name, 'project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileKiroAgentJson(agent)) });
    readmeLines.push(`- Agent \`${agent.name}\` -> \`${target}\``);
  }

  for (const steer of pack.steering ?? []) {
    const target = toArchiveRelativePath(getKiroSteeringPath(steer.id));
    entries.push({ relativePath: target, bytes: enc.encode(mergeKiroSteering(null, steer)) });
    readmeLines.push(`- Steering \`${steer.id}\` -> \`${target}\``);
  }

  for (const hook of pack.hooks ?? []) {
    const target = toArchiveRelativePath(getKiroHookPath(hook.id, 'project'));
    entries.push({ relativePath: target, bytes: enc.encode(compileKiroHookFileJson(hook)) });
    readmeLines.push(`- Hook \`${hook.id}\` -> \`${target}\``);
  }

  if (pack.mcpServers?.length) {
    const target = toArchiveRelativePath(getKiroMcpConfigPath());
    entries.push({ relativePath: target, bytes: enc.encode(compileKiroMcpJson(pack.mcpServers)) });
    readmeLines.push(`- MCP servers -> \`${target}\``);
  }

  entries.push({ relativePath: 'AGENTLINK-README.md', bytes: enc.encode(`${readmeLines.join('\n')}\n`) });
  return entries;
}

export function downloadKiroPackZip(
  pack: KiroConfigPack,
  filename = 'agentlink-kiro-pack.zip',
): Uint8Array {
  const zipBytes = createZipArchive(buildKiroExportPlan(pack));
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

export function buildKiroCopyPrompt(pack: KiroConfigPack, note?: string): string {
  const parts: string[] = [];
  if (note?.trim()) parts.push(note.trim());

  for (const agent of pack.agents ?? []) {
    parts.push(`## Agent: ${agent.name} (${getKiroAgentPath(agent.name, 'project')})\n\n\`\`\`json\n${compileKiroAgentJson(agent).trim()}\n\`\`\``);
  }
  for (const steer of pack.steering ?? []) {
    parts.push(`## Steering: ${steer.id} (${getKiroSteeringPath(steer.id)})\n\n${steer.content.trim()}`);
  }
  for (const hook of pack.hooks ?? []) {
    parts.push(`## Hook: ${hook.id} (${getKiroHookPath(hook.id, 'project')})\n\n\`\`\`json\n${compileKiroHookFileJson(hook).trim()}\n\`\`\``);
  }
  if (pack.mcpServers?.length) {
    parts.push(`## MCP Config (.kiro/settings/mcp.json)\n\n\`\`\`json\n${compileKiroMcpJson(pack.mcpServers).trim()}\n\`\`\``);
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

export async function saveKiroPackToDirectory(
  rootDir: DirectoryHandleLike,
  pack: KiroConfigPack,
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  const maybeConfirm = async (relPath: string, existing: string | null): Promise<boolean> =>
    existing !== null && saveOpts.onConfirmOverwrite ? Boolean(await saveOpts.onConfirmOverwrite(relPath)) : true;

  for (const agent of pack.agents ?? []) {
    const relTarget = toArchiveRelativePath(getKiroAgentPath(agent.name, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, compileKiroAgentJson(agent));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  for (const steer of pack.steering ?? []) {
    const relTarget = toArchiveRelativePath(getKiroSteeringPath(steer.id));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, mergeKiroSteering(existing, steer));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  for (const hook of pack.hooks ?? []) {
    const relTarget = toArchiveRelativePath(getKiroHookPath(hook.id, 'project'));
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, compileKiroHookFileJson(hook));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  if (pack.mcpServers?.length) {
    const relTarget = toArchiveRelativePath(getKiroMcpConfigPath());
    const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
    const existing = await readExistingText(dir, fileName);
    if (await maybeConfirm(relTarget, existing)) {
      await writeText(dir, fileName, mergeKiroMcpJson(existing, pack.mcpServers));
      written.push(relTarget);
    } else skipped.push(relTarget);
  }

  return { written, skipped, quarantined };
}
