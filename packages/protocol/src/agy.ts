import type { McpServerSpec, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// Google Antigravity CLI (`agy`) configuration surfaces
// ---------------------------------------------------------------------------

export type AgyOutputFormat = 'text' | 'json';
export type AgyScope = 'project' | 'global';
export type AgyMcpScope = 'project' | 'global';

export interface AgyRuleSpec {
  id: string;
  content: string;
  scope?: AgyScope;
}

export type AgyMemoryTarget =
  | 'AGENTS.md'
  | 'GEMINI.md'
  | '.agents/AGENTS.md'
  | '.agents/GEMINI.md'
  | '~/.gemini/config/AGENTS.md';

export interface AgyMemorySpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: AgyMemoryTarget;
}

/** Unified bundle for exporting/previewing an Antigravity (`.agents/`) configuration pack. */
export interface AgyConfigPack {
  rules?: AgyRuleSpec[];
  memory?: AgyMemorySpec[];
  skills?: SkillBundle[];
  mcpServers?: McpServerSpec[];
  mcpScope?: AgyMcpScope;
}

// ---------------------------------------------------------------------------
// `agy -p` headless run options
// ---------------------------------------------------------------------------

export interface AgyRunOptions {
  /** Output format (`--output-format`, defaults to `'text'`). */
  outputFormat?: AgyOutputFormat;
}
