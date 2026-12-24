import type { AgentStreamEvent, PermissionMode } from '@web-agent-link/protocol';

export interface PermissionDecisionRequest {
  requestId: string;
  tool: string;
  summary: string;
  input?: unknown;
  permissionMode: PermissionMode;
  allowUnsafeModes?: boolean;
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface PermissionDecision {
  allow: boolean;
  reason?: string;
}

const MUTATING_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'bash',
  'shell',
  'execute',
  'terminal',
  'delete',
  'rm',
  'create_file',
  'modify_file',
  'apply_patch',
]);

function matchesToolRule(tool: string, rules?: string[]): boolean {
  if (!rules?.length) return false;
  const lower = tool.toLowerCase();
  return rules.some((rule) => {
    const base = rule.trim().toLowerCase().split('(')[0]?.trim() ?? '';
    return base === lower || base === '*';
  });
}

/**
 * Policy-based permission broker for Phase 2 persistent CLI transports
 * (Claude `can_use_tool`, ACP `session/request_permission`, Codex approvals).
 * Emits a `permission_request` stream event hook and applies safe non-interactive defaults.
 */
export class PermissionBroker {
  constructor(
    private readonly customHandler?: (req: PermissionDecisionRequest) => Promise<PermissionDecision>,
  ) {}

  async decide(
    req: PermissionDecisionRequest,
    emit?: (event: AgentStreamEvent) => void,
  ): Promise<PermissionDecision> {
    emit?.({
      type: 'permission_request',
      requestId: req.requestId,
      tool: req.tool,
      summary: req.summary,
    });

    if (this.customHandler) {
      return this.customHandler(req);
    }

    if (matchesToolRule(req.tool, req.disallowedTools)) {
      return { allow: false, reason: `Tool '${req.tool}' is explicitly disallowed` };
    }

    if (matchesToolRule(req.tool, req.allowedTools)) {
      return { allow: true };
    }

    if (req.permissionMode === 'read-only') {
      const lower = req.tool.toLowerCase();
      if (MUTATING_TOOL_NAMES.has(lower)) {
        return { allow: false, reason: `Tool '${req.tool}' denied in read-only mode` };
      }
      return { allow: true };
    }

    return { allow: true };
  }
}
