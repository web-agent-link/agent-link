import type { AgentId, McpServerSpec, SkillBundle } from '@web-agent-link/protocol';
import {
  compileMcpForAgent,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getMcpConfigMeta,
  isExecutableScriptPath,
  mergeMcpConfig,
  normalizeSafeRelativePath,
} from '@web-agent-link/core-engine';

export interface ExportFileEntry {
  relativePath: string;
  bytes: Uint8Array;
  isScript?: boolean;
}

export interface DirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
}

export interface FileHandleLike {
  getFile(): Promise<{ text(): Promise<string> }>;
  createWritable(): Promise<{
    write(data: Uint8Array | string): Promise<void>;
    close(): Promise<void>;
  }>;
}

export interface SaveToDirectoryOptions {
  allowScripts?: boolean;
  onConfirmOverwrite?: (relativePath: string) => Promise<boolean> | boolean;
}

export interface SaveToDirectoryResult {
  written: string[];
  skipped: string[];
  quarantined: string[];
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as Record<string, unknown>).showDirectoryPicker === 'function';
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildExportPlan(
  options: { bundle?: SkillBundle; mcpSpec?: McpServerSpec; agentId: AgentId },
): ExportFileEntry[] {
  const enc = new TextEncoder();
  const entries: ExportFileEntry[] = [];
  const readmeLines = [
    '# AgentLink Export',
    '',
    `Target agent: ${options.agentId}`,
    '',
  ];

  if (options.bundle) {
    const skillPaths = getAgentSkillPaths(options.agentId);
    if (!skillPaths) {
      throw new Error(`Unsupported agent for skill export: '${options.agentId}'`);
    }
    for (const file of options.bundle.files) {
      const safeRel = normalizeSafeRelativePath(file.path);
      if (!safeRel) {
        throw new Error(`Unsafe file path in skill bundle: '${file.path}'`);
      }
      entries.push({
        relativePath: `${skillPaths.projectDir}/${options.bundle.id}/${safeRel}`,
        bytes: decodeBase64Strict(file.contentBase64),
        isScript: isExecutableScriptPath(safeRel),
      });
    }
    readmeLines.push(`- Skill \`${options.bundle.id}\` -> \`${skillPaths.projectDir}/${options.bundle.id}/\``);
  }

  if (options.mcpSpec) {
    const compiled = compileMcpForAgent(options.mcpSpec, options.agentId);
    entries.push({
      relativePath: compiled.projectPath,
      bytes: enc.encode(`${compiled.content.trimEnd()}\n`),
    });
    readmeLines.push(`- MCP \`${options.mcpSpec.name}\` -> \`${compiled.projectPath}\``);
  }

  entries.push({
    relativePath: 'AGENTLINK-README.md',
    bytes: enc.encode(`${readmeLines.join('\n')}\n`),
  });

  return entries;
}

/**
 * Pure-TS dependency-free ZIP (STORE) archive creator.
 * Works cleanly in browsers, Node, Windows Explorer, macOS, and unzip tools.
 */
export function createZipArchive(entries: ExportFileEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.relativePath.replace(/\\/g, '/'));
    const data = entry.bytes;
    const sum = crc32(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // STORE (no compression)
    lv.setUint16(10, 0, true); // Mod time
    lv.setUint16(12, 0, true); // Mod date
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central dir signature
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, cursor);
    cursor += p.length;
  }
  return out;
}

export function downloadFallbackZip(
  options: { bundle?: SkillBundle; mcpSpec?: McpServerSpec; agentId: AgentId; filename?: string },
): Uint8Array {
  const entries = buildExportPlan(options);
  const zipBytes = createZipArchive(entries);
  if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
    const copy = new Uint8Array(zipBytes);
    const blob = new Blob([copy], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = options.filename ?? `agentlink-${options.agentId}-export.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
  return zipBytes;
}

export function buildCopyPrompt(options: {
  bundle?: SkillBundle;
  mcpSpec?: McpServerSpec;
  agentId: AgentId;
  note?: string;
}): string {
  const parts: string[] = [];
  if (options.note) {
    parts.push(options.note.trim());
  }
  if (options.bundle) {
    const skillMd = options.bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
    if (skillMd) {
      parts.push(`## Skill: ${options.bundle.id}\n\n${decodeUtf8Fatal(decodeBase64Strict(skillMd.contentBase64)).trim()}`);
    }
  }
  if (options.mcpSpec) {
    const compiled = compileMcpForAgent(options.mcpSpec, options.agentId);
    parts.push(
      `## MCP Config (${compiled.projectPath})\n\n\`\`\`${compiled.format}\n${compiled.content.trim()}\n\`\`\``,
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

export async function saveToDirectoryPicker(
  rootDir: DirectoryHandleLike,
  options: { bundle?: SkillBundle; mcpSpec?: McpServerSpec; agentId: AgentId },
  saveOpts: SaveToDirectoryOptions = {},
): Promise<SaveToDirectoryResult> {
  const written: string[] = [];
  const skipped: string[] = [];
  const quarantined: string[] = [];

  if (options.bundle) {
    const skillPaths = getAgentSkillPaths(options.agentId);
    if (!skillPaths) {
      throw new Error(`Unsupported agent for skill export: '${options.agentId}'`);
    }
    for (const file of options.bundle.files) {
      const safeRel = normalizeSafeRelativePath(file.path);
      if (!safeRel) throw new Error(`Unsafe file path in skill bundle: '${file.path}'`);

      const relTarget = `${skillPaths.projectDir}/${options.bundle.id}/${safeRel}`;
      if (isExecutableScriptPath(safeRel) && !saveOpts.allowScripts) {
        quarantined.push(relTarget);
        continue;
      }

      const { dir, fileName } = await resolveParentAndName(rootDir, relTarget);
      const existing = await readExistingText(dir, fileName);
      if (existing !== null && saveOpts.onConfirmOverwrite) {
        const ok = await saveOpts.onConfirmOverwrite(relTarget);
        if (!ok) {
          skipped.push(relTarget);
          continue;
        }
      }
      const fh = await dir.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(decodeBase64Strict(file.contentBase64));
      await writable.close();
      written.push(relTarget);
    }
  }

  if (options.mcpSpec) {
    const meta = getMcpConfigMeta(options.agentId);
    const { dir, fileName } = await resolveParentAndName(rootDir, meta.projectPath);
    const existing = await readExistingText(dir, fileName);
    if (existing !== null && saveOpts.onConfirmOverwrite) {
      const ok = await saveOpts.onConfirmOverwrite(meta.projectPath);
      if (!ok) {
        skipped.push(meta.projectPath);
        return { written, skipped, quarantined };
      }
    }
    const merged = mergeMcpConfig(existing, options.mcpSpec, options.agentId);
    const fh = await dir.getFileHandle(fileName, { create: true });
    const writable = await fh.createWritable();
    await writable.write(merged);
    await writable.close();
    written.push(meta.projectPath);
  }

  return { written, skipped, quarantined };
}
