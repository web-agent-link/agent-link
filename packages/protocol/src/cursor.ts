import type { McpServerSpec } from './index.js';

// ---------------------------------------------------------------------------
// Cursor CLI (`cursor-agent`) configuration surfaces (.cursor/rules, mcp.json)
// ---------------------------------------------------------------------------

export type CursorOutputFormat = 'text' | 'json' | 'stream-json';
export type CursorMcpScope = 'project' | 'global';

export interface CursorRuleSpec {
  id: string;
  description?: string;
  globs?: string[];
  alwaysApply?: boolean;
  content: string;
}

export interface CursorInstructionsSpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: 'AGENTS.md';
}

/** Unified bundle for exporting/previewing a `.cursor/` configuration pack. */
export interface CursorConfigPack {
  rules?: CursorRuleSpec[];
  instructions?: CursorInstructionsSpec[];
  mcpServers?: McpServerSpec[];
  mcpScope?: CursorMcpScope;
}

// ---------------------------------------------------------------------------
// `cursor-agent` headless run options
// ---------------------------------------------------------------------------

export interface CursorRunOptions {
  /** Output format (`--output-format`). */
  outputFormat?: CursorOutputFormat;
  /** Stream partial text chunks with `stream-json` (`--stream-partial-output`). */
  streamPartialOutput?: boolean;
  /** Continue the most recent chat (`--continue`). */
  continueLast?: boolean;
  /** Auto-approve configured MCP servers (`--approve-mcps` — gated behind `allowUnsafeModes`). */
  approveMcps?: boolean;
}
