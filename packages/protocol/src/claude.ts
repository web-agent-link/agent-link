import type { McpServerSpec, Scope, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// Phase 2: Claude Code configuration surfaces (.claude/*, CLAUDE.md, settings)
// ---------------------------------------------------------------------------

export type ClaudePermissionMode =
  | 'default'
  | 'plan'
  | 'acceptEdits'
  | 'dontAsk'
  | 'bypassPermissions';

export type ClaudeSettingSource = 'user' | 'project' | 'local';
export type ClaudeSettingsScope = 'user' | 'project' | 'local';
export type ClaudeEffortLevel = 'low' | 'medium' | 'high' | 'max';

export type ClaudeHookEvent =
  | 'SessionStart'
  | 'SessionEnd'
  | 'Setup'
  | 'UserPromptSubmit'
  | 'UserPromptExpansion'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PermissionRequest'
  | 'Notification'
  | 'Stop'
  | 'StopFailure'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'PreCompact'
  | 'Interrupt';

export type ClaudeHookHandler =
  | {
      type: 'command';
      command: string;
      timeout?: number;
      async?: boolean;
      statusMessage?: string;
    }
  | {
      type: 'http';
      url: string;
      headers?: Record<string, string>;
      allowedEnvVars?: string[];
      timeout?: number;
      statusMessage?: string;
    }
  | {
      type: 'mcp_tool';
      server: string;
      tool: string;
      args?: Record<string, unknown>;
      timeout?: number;
      statusMessage?: string;
    }
  | {
      type: 'prompt';
      prompt: string;
      model?: string;
      timeout?: number;
      statusMessage?: string;
    }
  | {
      type: 'agent';
      prompt: string;
      model?: string;
      timeout?: number;
      statusMessage?: string;
    };

export interface ClaudeHookMatcher {
  matcher?: string;
  hooks: ClaudeHookHandler[];
}

export type ClaudeHooksConfig = Partial<Record<ClaudeHookEvent, ClaudeHookMatcher[]>>;

export interface ClaudeMcpServerMatcher {
  serverName?: string;
  serverCommand?: string[];
  serverUrl?: string;
}

export interface ClaudePermissionsConfig {
  allow?: string[];
  ask?: string[];
  deny?: string[];
  additionalDirectories?: string[];
  defaultMode?: ClaudePermissionMode;
  disableBypassPermissionsMode?: 'disable';
}

export interface ClaudeMcpApprovalConfig {
  enableAllProjectMcpServers?: boolean;
  enabledMcpjsonServers?: string[];
  disabledMcpjsonServers?: string[];
  allowedMcpServers?: ClaudeMcpServerMatcher[];
  deniedMcpServers?: ClaudeMcpServerMatcher[];
}

export interface ClaudeSettingsSpec extends ClaudeMcpApprovalConfig {
  model?: string;
  env?: Record<string, string>;
  permissions?: ClaudePermissionsConfig;
  hooks?: ClaudeHooksConfig;
  outputStyle?: string;
  cleanupPeriodDays?: number;
  includeCoAuthoredBy?: boolean;
  /** Additional forward-compatible keys preserved during non-destructive merges. */
  extra?: Record<string, unknown>;
}

export interface ClaudeSubagentSpec {
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  permissionMode?: ClaudePermissionMode;
  maxTurns?: number;
  skills?: string[];
  mcpServers?: Array<string | Record<string, unknown>>;
  hooks?: ClaudeHooksConfig;
  memory?: 'user' | 'project' | 'local';
  scope?: Exclude<Scope, 'session'>;
}

/** Inline JSON object shape accepted by `claude --agents <json>`. */
export interface ClaudeInlineAgentDef {
  description: string;
  prompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
}

export interface ClaudeRuleSpec {
  id: string;
  content: string;
  /** Optional YAML frontmatter glob patterns scoping when the rule applies. */
  paths?: string[];
  scope?: Exclude<Scope, 'session'>;
}

export type ClaudeMemoryTarget =
  | 'CLAUDE.md'
  | '.claude/CLAUDE.md'
  | 'CLAUDE.local.md'
  | '~/.claude/CLAUDE.md';

export interface ClaudeMemorySpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: ClaudeMemoryTarget;
}

export interface ClaudeOutputStyleSpec {
  name: string;
  description: string;
  prompt: string;
  keepCodingInstructions?: boolean;
  scope?: Exclude<Scope, 'session'>;
}

export interface ClaudeSkillFrontmatter {
  name: string;
  description: string;
  argumentHint?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string[];
  model?: string;
  permissionMode?: ClaudePermissionMode;
  context?: 'fork';
  agent?: string;
  hooks?: ClaudeHooksConfig;
  effort?: ClaudeEffortLevel;
  metadata: Record<string, unknown>;
  body: string;
}

/** Unified bundle for exporting/previewing a full `.claude/` configuration pack. */
export interface ClaudeConfigPack {
  settings?: ClaudeSettingsSpec;
  settingsScope?: ClaudeSettingsScope;
  subagents?: ClaudeSubagentSpec[];
  rules?: ClaudeRuleSpec[];
  memory?: ClaudeMemorySpec[];
  outputStyles?: ClaudeOutputStyleSpec[];
  skills?: SkillBundle[];
  mcpServers?: McpServerSpec[];
}

// ---------------------------------------------------------------------------
// Phase 3: Run options, rich stream events, and inspection summaries
// ---------------------------------------------------------------------------

export interface ClaudeRunOptions {
  /** Override mapped permissionMode with a native Claude Code permission mode. */
  permissionModeOverride?: ClaudePermissionMode;
  /** Tools explicitly pre-approved without prompting (e.g. `Bash(git diff *)`). */
  allowedTools?: string[];
  /** Tools explicitly disallowed for the run. */
  disallowedTools?: string[];
  /** Restrict built-in tool set (empty array disables all built-in tools). */
  tools?: string[];
  /** Replace the default system prompt. */
  systemPrompt?: string;
  /** Append instructions to the default system prompt. */
  appendSystemPrompt?: string;
  /** Maximum number of agentic turns before halting. */
  maxTurns?: number;
  /** Maximum estimated API spend in USD before halting. */
  maxBudgetUsd?: number;
  /** Fallback model when the primary model is overloaded or unavailable. */
  fallbackModel?: string;
  /** Reasoning effort level. */
  effort?: ClaudeEffortLevel;
  /** JSON Schema for validated structured output (`--json-schema`). */
  jsonSchema?: Record<string, unknown>;
  /** Branch a new session when resuming (`--fork-session`). */
  forkSession?: boolean;
  /** Continue the most recent conversation in cwd (`--continue`). */
  continueLast?: boolean;
  /** Explicit Claude session UUID (`--session-id`). */
  agentSessionId?: string;
  /** Which settings scopes Claude should load (`--setting-sources`). */
  settingSources?: ClaudeSettingSource[];
  /** Minimal isolated mode skipping auto-discovery (`--bare`). */
  bare?: boolean;
  /** Additional working directories (`--add-dir`). */
  addDirs?: string[];
  /** Ephemeral inline MCP config (`--mcp-config`). */
  inlineMcpConfig?: Record<string, unknown>;
  /** Ignore all MCP servers except those in `inlineMcpConfig` (`--strict-mcp-config`). */
  strictMcpConfig?: boolean;
  /** Ephemeral inline settings JSON (`--settings`). */
  inlineSettings?: ClaudeSettingsSpec;
  /** Ephemeral inline subagent definitions (`--agents`). */
  inlineAgents?: Record<string, ClaudeInlineAgentDef>;
  /** Local plugin directories to load (`--plugin-dir`). */
  pluginDirs?: string[];
  /** Disable slash command expansion (`--disable-slash-commands`). */
  disableSlashCommands?: boolean;
  /** Output style name to apply for the run. */
  outputStyle?: string;
}

export interface ClaudeUsageMetrics {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface ClaudePermissionDenial {
  toolName: string;
  toolUseId?: string;
  toolInput?: unknown;
}

export interface ClaudeMcpServerStatus {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | (string & {});
  error?: string;
}

export interface ClaudeProjectSummary {
  cwd: string;
  hasClaudeMd: boolean;
  settingsScopes: ClaudeSettingsScope[];
  subagents: string[];
  rules: string[];
  outputStyles: string[];
  hookEvents: ClaudeHookEvent[];
  mcpServerNames: string[];
}
