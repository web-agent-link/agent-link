import type {
  ClaudeHookEvent,
  ClaudeHookHandler,
  ClaudePermissionMode,
  ClaudeSettingsScope,
  ClaudeSettingsSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { scanTextForSecrets } from '../sanitize.js';
import { isClaudeEnvPlaceholder } from './mcp.js';
import { scanClaudeHooks, scanClaudePermissions } from './sanitize.js';

export const CLAUDE_SETTINGS_PATHS: Record<ClaudeSettingsScope, string> = {
  project: '.claude/settings.json',
  local: '.claude/settings.local.json',
  user: '~/.claude/settings.json',
};

const VALID_HOOK_EVENTS = new Set<ClaudeHookEvent>([
  'SessionStart',
  'SessionEnd',
  'Setup',
  'UserPromptSubmit',
  'UserPromptExpansion',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionRequest',
  'Notification',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'Interrupt',
]);

const VALID_PERMISSION_MODES = new Set<ClaudePermissionMode>([
  'default',
  'plan',
  'acceptEdits',
  'dontAsk',
  'bypassPermissions',
]);

export function getClaudeSettingsPath(scope: ClaudeSettingsScope = 'project'): string {
  return CLAUDE_SETTINGS_PATHS[scope];
}

function dedupeStrings(items: string[]): string[] {
  return Array.from(new Set(items.map((s) => s.trim()).filter(Boolean)));
}

function validateHookHandler(event: string, handler: ClaudeHookHandler, errors: string[]): void {
  if (!handler || typeof handler !== 'object') {
    errors.push(`Hook '${event}' contains a non-object handler`);
    return;
  }
  switch (handler.type) {
    case 'command':
      if (!handler.command || !handler.command.trim()) {
        errors.push(`Hook '${event}' command handler requires a non-empty command`);
      }
      break;
    case 'http':
      if (!handler.url || !handler.url.trim()) {
        errors.push(`Hook '${event}' http handler requires a URL`);
      }
      break;
    case 'mcp_tool':
      if (!handler.server?.trim() || !handler.tool?.trim()) {
        errors.push(`Hook '${event}' mcp_tool handler requires non-empty server and tool`);
      }
      break;
    case 'prompt':
    case 'agent':
      if (!handler.prompt || !handler.prompt.trim()) {
        errors.push(`Hook '${event}' ${handler.type} handler requires a non-empty prompt`);
      }
      break;
    default:
      errors.push(`Hook '${event}' has unsupported handler type '${String((handler as { type?: unknown }).type)}'`);
  }

  if (handler.timeout !== undefined && (typeof handler.timeout !== 'number' || handler.timeout <= 0)) {
    errors.push(`Hook '${event}' handler timeout must be a positive number`);
  }
}

export function validateClaudeSettings(spec: ClaudeSettingsSpec): ValidationResult {
  const errors: string[] = [];
  const findings: RiskFinding[] = [];

  if (spec.cleanupPeriodDays !== undefined) {
    if (!Number.isInteger(spec.cleanupPeriodDays) || spec.cleanupPeriodDays < 1) {
      errors.push('cleanupPeriodDays must be a positive integer');
    }
  }

  if (spec.permissions) {
    if (
      spec.permissions.defaultMode !== undefined &&
      !VALID_PERMISSION_MODES.has(spec.permissions.defaultMode)
    ) {
      errors.push(`Invalid permissions.defaultMode '${String(spec.permissions.defaultMode)}'`);
    }
    findings.push(...scanClaudePermissions(spec.permissions));
  }

  if (spec.hooks) {
    for (const [event, matchers] of Object.entries(spec.hooks)) {
      if (!VALID_HOOK_EVENTS.has(event as ClaudeHookEvent)) {
        errors.push(`Unknown Claude hook event '${event}'`);
        continue;
      }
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
          validateHookHandler(event, h, errors);
        }
      }
    }
    findings.push(...scanClaudeHooks(spec.hooks));
  }

  if (spec.env) {
    for (const [k, v] of Object.entries(spec.env)) {
      if (typeof v !== 'string') {
        errors.push(`env.${k} must be a string`);
        continue;
      }
      if (v && !isClaudeEnvPlaceholder(v)) {
        for (const secret of scanTextForSecrets(v)) {
          findings.push({
            severity: 'high',
            reason: `env.${k} appears to contain a hardcoded secret (${secret})`,
          });
        }
      }
    }
  }

  if (spec.enableAllProjectMcpServers === true) {
    findings.push({
      severity: 'warning',
      reason: 'enableAllProjectMcpServers automatically trusts all .mcp.json servers in the project',
    });
  }

  return { valid: errors.length === 0, errors, findings };
}

export function compileClaudeSettings(spec: ClaudeSettingsSpec): string {
  return mergeClaudeSettings(null, spec);
}

/**
 * Non-destructively merges a `ClaudeSettingsSpec` into an existing Claude
 * `settings.json` document while preserving unrelated keys and deduping list rules.
 */
export function mergeClaudeSettings(
  existingJson: string | null | undefined,
  patch: ClaudeSettingsSpec,
): string {
  let doc: Record<string, unknown> = {};
  if (existingJson && existingJson.trim().length > 0) {
    const parsed = JSON.parse(existingJson) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Existing Claude settings.json is not a JSON object');
    }
    doc = { ...(parsed as Record<string, unknown>) };
  }

  if (patch.extra) {
    Object.assign(doc, patch.extra);
  }
  if (patch.model !== undefined) doc.model = patch.model;
  if (patch.outputStyle !== undefined) doc.outputStyle = patch.outputStyle;
  if (patch.cleanupPeriodDays !== undefined) doc.cleanupPeriodDays = patch.cleanupPeriodDays;
  if (patch.includeCoAuthoredBy !== undefined) doc.includeCoAuthoredBy = patch.includeCoAuthoredBy;
  if (patch.enableAllProjectMcpServers !== undefined) {
    doc.enableAllProjectMcpServers = patch.enableAllProjectMcpServers;
  }
  if (patch.enabledMcpjsonServers) {
    const prev = Array.isArray(doc.enabledMcpjsonServers) ? (doc.enabledMcpjsonServers as string[]) : [];
    doc.enabledMcpjsonServers = dedupeStrings([...prev, ...patch.enabledMcpjsonServers]);
  }
  if (patch.disabledMcpjsonServers) {
    const prev = Array.isArray(doc.disabledMcpjsonServers) ? (doc.disabledMcpjsonServers as string[]) : [];
    doc.disabledMcpjsonServers = dedupeStrings([...prev, ...patch.disabledMcpjsonServers]);
  }
  if (patch.allowedMcpServers) doc.allowedMcpServers = patch.allowedMcpServers;
  if (patch.deniedMcpServers) doc.deniedMcpServers = patch.deniedMcpServers;

  if (patch.env) {
    const prevEnv =
      typeof doc.env === 'object' && doc.env !== null && !Array.isArray(doc.env)
        ? (doc.env as Record<string, unknown>)
        : {};
    doc.env = { ...prevEnv, ...patch.env };
  }

  if (patch.permissions) {
    const prevPerms =
      typeof doc.permissions === 'object' && doc.permissions !== null && !Array.isArray(doc.permissions)
        ? ({ ...(doc.permissions as Record<string, unknown>) } as Record<string, unknown>)
        : {};

    for (const listKey of ['allow', 'ask', 'deny', 'additionalDirectories'] as const) {
      const nextList = patch.permissions[listKey];
      if (nextList) {
        const prevList = Array.isArray(prevPerms[listKey]) ? (prevPerms[listKey] as string[]) : [];
        prevPerms[listKey] = dedupeStrings([...prevList, ...nextList]);
      }
    }
    if (patch.permissions.defaultMode !== undefined) {
      prevPerms.defaultMode = patch.permissions.defaultMode;
    }
    if (patch.permissions.disableBypassPermissionsMode !== undefined) {
      prevPerms.disableBypassPermissionsMode = patch.permissions.disableBypassPermissionsMode;
    }
    doc.permissions = prevPerms;
  }

  if (patch.hooks) {
    const prevHooks =
      typeof doc.hooks === 'object' && doc.hooks !== null && !Array.isArray(doc.hooks)
        ? ({ ...(doc.hooks as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    for (const [event, matchers] of Object.entries(patch.hooks)) {
      if (matchers) {
        prevHooks[event] = matchers;
      }
    }
    doc.hooks = prevHooks;
  }

  return `${JSON.stringify(doc, null, 2)}\n`;
}
