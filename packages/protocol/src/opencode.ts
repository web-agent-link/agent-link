import type { McpServerSpec, Scope, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// OpenCode configuration surfaces (opencode.jsonc, agents, commands, AGENTS.md)
// ---------------------------------------------------------------------------

export type OpenCodeConfigScope = 'project' | 'local' | 'global';
export type OpenCodePermissionEffect = 'allow' | 'deny' | 'ask';

export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: OpenCodePermissionEffect;
}

export type OpenCodeMcpTimeout =
  | number
  | {
      startup?: number;
      catalog?: number;
    };

export interface OpenCodeMcpServerOptions {
  oauth?: boolean;
  disabled?: boolean;
  timeout?: OpenCodeMcpTimeout;
}

export interface OpenCodeMcpServerSpec extends McpServerSpec {
  opencode?: OpenCodeMcpServerOptions;
}

export interface OpenCodeAgentSpec {
  name: string;
  description?: string;
  prompt: string;
  model?: string;
  permissions?: OpenCodePermissionRule[];
  scope?: Exclude<Scope, 'session'>;
}

export interface OpenCodeCommandSpec {
  /** Supports nested names like `team/review`. */
  name: string;
  description?: string;
  template: string;
  agent?: string;
  model?: string;
  scope?: Exclude<Scope, 'session'>;
}

export type OpenCodePluginEntry =
  | string
  | {
      package: string;
      options?: Record<string, unknown>;
    };

export type OpenCodeInstructionsTarget = 'AGENTS.md' | '~/.config/opencode/AGENTS.md';

export interface OpenCodeInstructionsSpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: OpenCodeInstructionsTarget;
}

export interface OpenCodeConfigSpec {
  $schema?: string;
  model?: string;
  instructions?: string[];
  permissions?: OpenCodePermissionRule[];
  plugins?: OpenCodePluginEntry[];
  agents?: Record<string, Omit<OpenCodeAgentSpec, 'name' | 'scope'>>;
  commands?: Record<string, Omit<OpenCodeCommandSpec, 'name' | 'scope'>>;
  mcpServers?: OpenCodeMcpServerSpec[];
  extra?: Record<string, unknown>;
}

/** Unified bundle for exporting/previewing an OpenCode configuration pack. */
export interface OpenCodeConfigPack {
  config?: OpenCodeConfigSpec;
  configScope?: OpenCodeConfigScope;
  instructions?: OpenCodeInstructionsSpec[];
  agents?: OpenCodeAgentSpec[];
  commands?: OpenCodeCommandSpec[];
  skills?: SkillBundle[];
  mcpServers?: OpenCodeMcpServerSpec[];
}

// ---------------------------------------------------------------------------
// OpenCode `opencode run` options
// ---------------------------------------------------------------------------

export interface OpenCodeRunOptions {
  /** Output format (`--format`, default `'json'`). */
  format?: 'json' | 'default';
  /** Target agent name (`--agent`). */
  agent?: string;
  /** Continue the last session (`--continue`). */
  continueLast?: boolean;
  /** Attached file paths (`--file`). */
  files?: string[];
  /** Publish a web share link (`--share`). */
  share?: boolean;
  /** Attach to an existing running OpenCode server (`--attach`). */
  attach?: boolean;
  /** Auto-approve non-denied permissions (`--auto` — gated behind host `allowUnsafeModes`). */
  auto?: boolean;
  /** Spin up an isolated private server (`--standalone`). */
  standalone?: boolean;
}
