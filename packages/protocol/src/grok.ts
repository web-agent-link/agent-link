import type { McpServerSpec, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// Grok Build (`grok`) configuration surfaces (~/.grok/config.toml, hooks, rules)
// ---------------------------------------------------------------------------

export type GrokScope = 'project' | 'global';
export type GrokOutputFormat = 'streaming-json' | 'text';

export type GrokHookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'UserPromptSubmit'
  | 'Stop'
  | (string & {});

export type GrokHookHandler =
  | { type: 'command'; command: string; timeout?: number }
  | { type: 'http'; url: string; timeout?: number };

export interface GrokHookMatcher {
  matcher?: string;
  hooks: GrokHookHandler[];
}

export interface GrokHookFileSpec {
  id: string;
  hooks: Partial<Record<GrokHookEvent, GrokHookMatcher[]>>;
  scope?: GrokScope;
}

export interface GrokMcpServerSpec extends McpServerSpec {
  startupTimeoutSec?: number;
}

export interface GrokConfigSpec {
  model?: string;
  sandbox?: string;
  mcpServers?: GrokMcpServerSpec[];
  extraToml?: string;
}

export interface GrokInstructionsSpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: 'AGENTS.md' | 'CLAUDE.md';
}

/** Unified bundle for exporting/previewing a `.grok/` configuration pack. */
export interface GrokConfigPack {
  config?: GrokConfigSpec;
  hooks?: GrokHookFileSpec[];
  instructions?: GrokInstructionsSpec[];
  skills?: SkillBundle[];
  mcpServers?: GrokMcpServerSpec[];
}

// ---------------------------------------------------------------------------
// `grok -p` headless run options
// ---------------------------------------------------------------------------

export interface GrokRunOptions {
  /** Output format (`--output-format`). */
  outputFormat?: GrokOutputFormat;
  /** Continue the latest session (`-c`). */
  continueLast?: boolean;
  /** Run inside an isolated git worktree (`-w <name>`). */
  worktree?: string;
  /** Sandbox profile (`--sandbox <profile>`). */
  sandbox?: string;
  /** Denied tool call patterns (`--deny`). */
  deny?: string[];
  /** Cap maximum agent turns (`--max-turns`). */
  maxTurns?: number;
  /** Skip confirmation prompts (`--yolo` — gated behind `allowUnsafeModes`). */
  yolo?: boolean;
  /** Trust project hooks (`--trust` — gated behind `allowUnsafeModes`). */
  trust?: boolean;
}
