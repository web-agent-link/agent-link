import type {
  AgentId,
  McpServerSpec,
  RiskFinding,
  Scope,
  SkillBundle,
} from '@web-agent-link/protocol';
import {
  isEnvPlaceholder,
  isExecutableScriptPath,
} from '@web-agent-link/core-engine';

export interface SkillApprovalPayload {
  bundle: SkillBundle;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  allowScripts?: boolean;
}

export interface McpApprovalPayload {
  spec: McpServerSpec;
  agentId?: AgentId;
  cwd?: string;
  sessionId?: string;
  stdioApproved?: boolean;
}

export interface SkillApprovalDecision {
  approved: boolean;
  scope?: Scope;
  allowScripts?: boolean;
}

export interface McpApprovalDecision {
  approved: boolean;
  scope?: Scope;
  stdioApproved?: boolean;
}

export interface RedactedHeaderSummary {
  name: string;
  isEnvRef: boolean;
}

export interface RedactedMcpReview {
  name: string;
  transport: McpServerSpec['transport'];
  url?: string;
  command?: string;
  args?: string[];
  headers: RedactedHeaderSummary[];
  envKeys: string[];
  allowedTools: string[];
  requestedScope: Scope;
  agentId: AgentId;
  findings: RiskFinding[];
}

export interface AuditLogEntry {
  timestamp: string;
  origin: string;
  action: 'skills.sync' | 'skills.remove' | 'mcp.register' | 'mcp.remove' | 'consent' | 'cache.set' | 'cache.delete' | 'cache.clear';
  target: string;
  outcome: 'approved' | 'denied' | 'cancelled' | 'error';
  detail?: string;
}

export const MAX_AUDIT_ENTRIES = 50;

export function appendAuditEntry(
  existing: AuditLogEntry[],
  entry: AuditLogEntry,
): AuditLogEntry[] {
  return [entry, ...existing].slice(0, MAX_AUDIT_ENTRIES);
}

export function skillHasExecutableScripts(bundle: SkillBundle): boolean {
  return bundle.files.some((f) => isExecutableScriptPath(f.path));
}

export function applySkillApprovalDecision(
  payload: SkillApprovalPayload,
  decision: SkillApprovalDecision,
): SkillApprovalPayload | null {
  if (!decision.approved) return null;
  const chosenScope: Scope = decision.scope ?? 'session';
  return {
    ...payload,
    allowScripts: Boolean(decision.allowScripts),
    bundle: {
      ...payload.bundle,
      scope: chosenScope,
    },
  };
}

export function applyMcpApprovalDecision(
  payload: McpApprovalPayload,
  decision: McpApprovalDecision,
): McpApprovalPayload | null {
  if (!decision.approved) return null;
  if (payload.spec.transport === 'stdio' && !decision.stdioApproved) {
    return null;
  }
  const chosenScope: Scope = decision.scope ?? 'session';
  return {
    ...payload,
    stdioApproved: payload.spec.transport === 'stdio' ? true : false,
    spec: {
      ...payload.spec,
      scope: chosenScope,
    },
  };
}

/**
 * Redacts all raw header values and env values before displaying MCP details in extension UI.
 */
export function redactMcpForReview(
  payload: McpApprovalPayload,
  findings: RiskFinding[],
): RedactedMcpReview {
  const { spec } = payload;
  return {
    name: spec.name,
    transport: spec.transport,
    ...(spec.url ? { url: spec.url } : {}),
    ...(spec.transport === 'stdio'
      ? { command: spec.command ?? '', args: spec.args ?? [] }
      : {}),
    headers: Object.entries(spec.headers ?? {}).map(([name, value]) => ({
      name,
      isEnvRef: isEnvPlaceholder(value),
    })),
    envKeys: Object.keys(spec.env ?? {}),
    allowedTools: spec.allowedTools ?? [],
    requestedScope: spec.scope,
    agentId: payload.agentId ?? 'claude',
    findings,
  };
}
