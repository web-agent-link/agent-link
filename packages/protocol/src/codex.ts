import type { McpServerSpec, Scope, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// OpenAI Codex CLI configuration surfaces (.codex/config.toml, AGENTS.md, rules)
// ---------------------------------------------------------------------------

export type CodexSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type CodexApprovalPolicy = 'on-request' | 'granular' | 'never';
export type CodexConfigScope = 'project' | 'global' | 'profile';
export type CodexToolApprovalMode = 'auto' | 'writes' | 'prompt';

export interface CodexMcpServerOptions {
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  enabledTools?: string[];
  disabledTools?: string[];
  defaultToolsApprovalMode?: CodexToolApprovalMode;
}

export interface CodexMcpServerSpec extends McpServerSpec {
  codex?: CodexMcpServerOptions;
}

export interface CodexPermissionProfile {
  extends?: ':read-only' | ':workspace' | (string & {});
  networkAccess?: boolean;
  writableRoots?: string[];
  excludeTmpdirEnvVar?: boolean;
}

export interface CodexConfigSpec {
  model?: string;
  sandboxMode?: CodexSandboxMode;
  approvalPolicy?: CodexApprovalPolicy;
  /** Mutually exclusive with `sandboxMode`. */
  defaultPermissions?: string;
  permissions?: Record<string, CodexPermissionProfile>;
  mcpServers?: CodexMcpServerSpec[];
  /** Additional raw TOML lines appended verbatim during compilation. */
  extraToml?: string;
}

export type CodexAgentsMdTarget = 'AGENTS.md' | 'AGENTS.override.md';

export interface CodexAgentsMdSpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: CodexAgentsMdTarget;
}

export interface CodexExecRuleSpec {
  id: string;
  content: string;
  scope?: Exclude<Scope, 'session'>;
}

/** Unified bundle for exporting/previewing a `.codex/` configuration pack. */
export interface CodexConfigPack {
  config?: CodexConfigSpec;
  configScope?: CodexConfigScope;
  profileName?: string;
  agentsMd?: CodexAgentsMdSpec[];
  execRules?: CodexExecRuleSpec[];
  skills?: SkillBundle[];
  mcpServers?: CodexMcpServerSpec[];
}

// ---------------------------------------------------------------------------
// Codex `codex exec` run options
// ---------------------------------------------------------------------------

export interface CodexRunOptions {
  /** Standalone profile name (`$CODEX_HOME/<profile>.config.toml`). */
  profile?: string;
  /** Override sandbox mode (`-s` / `--sandbox`). */
  sandboxMode?: CodexSandboxMode;
  /** Approval policy override. */
  approvalPolicy?: CodexApprovalPolicy;
  /** Path to JSON Schema file constraining the final output (`--output-schema`). */
  outputSchema?: string;
  /** Path to write the assistant's final message (`-o` / `--output-last-message`). */
  outputLastMessage?: string;
  /** Image paths attached via `-i` / `--image`. */
  images?: string[];
  /** Additional writable directories (`--add-dir`). */
  addDirs?: string[];
  /** Resume the most recent session in cwd (`exec resume --last`). */
  resumeLast?: boolean;
  /** Skip git repository trust check (`--skip-git-repo-check`, default true in adapter). */
  skipGitRepoCheck?: boolean;
}
