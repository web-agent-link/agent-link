import type {
  GeminiApprovalMode,
  GeminiSettingsScope,
  GeminiSettingsSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { mergeGeminiMcpIntoSettings, validateGeminiMcpSpec } from './mcp.js';
import { scanGeminiApprovalMode, scanGeminiHooks } from './sanitize.js';

export const GEMINI_SETTINGS_PATHS: Record<GeminiSettingsScope, string> = {
  project: '.gemini/settings.json',
  global: '~/.gemini/settings.json',
};

const VALID_APPROVAL_MODES = new Set<GeminiApprovalMode>([
  'default',
  'auto_edit',
  'plan',
  'yolo',
]);

export function getGeminiSettingsPath(scope: GeminiSettingsScope = 'project'): string {
  return GEMINI_SETTINGS_PATHS[scope];
}

export function validateGeminiSettings(spec: GeminiSettingsSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (spec.approvalMode !== undefined && !VALID_APPROVAL_MODES.has(spec.approvalMode)) {
    errors.push(`Invalid Gemini approvalMode '${String(spec.approvalMode)}'`);
  }
  findings.push(...scanGeminiApprovalMode(spec.approvalMode));

  if (spec.hooks) {
    for (const [event, matchers] of Object.entries(spec.hooks)) {
      if (!Array.isArray(matchers)) {
        errors.push(`Hook '${event}' value must be an array of matchers`);
        continue;
      }
      for (const m of matchers) {
        if (!Array.isArray(m.hooks) || m.hooks.length === 0) {
          errors.push(`Hook '${event}' matcher requires a non-empty hooks array`);
          continue;
        }
        for (const h of m.hooks) {
          if (h.type !== 'command' || !h.command?.trim()) {
            errors.push(`Hook '${event}' requires type "command" with a non-empty command`);
          }
        }
      }
    }
    findings.push(...scanGeminiHooks(spec.hooks));
  }

  if (spec.mcpServers) {
    for (const server of spec.mcpServers) {
      const res = validateGeminiMcpSpec(server);
      errors.push(...res.errors);
      findings.push(...res.findings);
    }
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileGeminiSettings(spec: GeminiSettingsSpec): string {
  return mergeGeminiSettings(null, spec);
}

export function mergeGeminiSettings(
  existingJson: string | null | undefined,
  patch: GeminiSettingsSpec,
): string {
  let doc: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Gemini settings.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }

  if (patch.extra) Object.assign(doc, patch.extra);
  if (patch.model !== undefined) doc.model = patch.model;
  if (patch.approvalMode !== undefined) doc.approvalMode = patch.approvalMode;
  if (patch.sandbox !== undefined) doc.sandbox = patch.sandbox;
  if (patch.excludeTools) {
    const prev = Array.isArray(doc.excludeTools) ? (doc.excludeTools as string[]) : [];
    doc.excludeTools = Array.from(new Set([...prev, ...patch.excludeTools.map((t) => t.trim()).filter(Boolean)]));
  }
  if (patch.hooks) {
    const prevHooks =
      typeof doc.hooks === 'object' && doc.hooks !== null && !Array.isArray(doc.hooks)
        ? ({ ...(doc.hooks as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    for (const [event, matchers] of Object.entries(patch.hooks)) {
      if (matchers) prevHooks[event] = matchers;
    }
    doc.hooks = prevHooks;
  }

  let out = `${JSON.stringify(doc, null, 2)}\n`;
  if (patch.mcpServers?.length) {
    out = mergeGeminiMcpIntoSettings(out, patch.mcpServers);
  }
  return out;
}
