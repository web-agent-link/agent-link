import type {
  CopilotInstructionsSpec,
  CopilotInstructionsTarget,
} from '@web-agent-link/protocol';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function getCopilotInstructionsPath(
  target: CopilotInstructionsTarget = '.github/copilot-instructions.md',
): string {
  return target;
}

/**
 * Non-destructively merges content into `.github/copilot-instructions.md` or `AGENTS.md`.
 * Uses bounded HTML comment markers when `spec.sectionId` is provided.
 */
export function mergeCopilotInstructions(
  existingContent: string | null | undefined,
  spec: CopilotInstructionsSpec,
): string {
  const existing = (existingContent ?? '').replace(/\r\n/g, '\n');
  const nextBody = spec.content.trim();

  if (!spec.sectionId) {
    if (!existing.trim()) return `${nextBody}\n`;
    return `${existing.trimEnd()}\n\n${nextBody}\n`;
  }

  const startMarker = `<!-- agentlink:start:${spec.sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${spec.sectionId} -->`;
  const block = `${startMarker}\n${nextBody}\n${endMarker}`;
  const blockRe = new RegExp(
    `${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`,
  );

  if (blockRe.test(existing)) {
    return `${existing.replace(blockRe, block).trimEnd()}\n`;
  }
  if (!existing.trim()) return `${block}\n`;
  return `${existing.trimEnd()}\n\n${block}\n`;
}

export function removeCopilotInstructionsSection(
  existingContent: string,
  sectionId: string,
): string {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const startMarker = `<!-- agentlink:start:${sectionId} -->`;
  const endMarker = `<!-- agentlink:end:${sectionId} -->`;
  const blockRe = new RegExp(
    `\\n?${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}\\n?`,
  );
  const stripped = normalized.replace(blockRe, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return stripped ? `${stripped}\n` : '';
}
