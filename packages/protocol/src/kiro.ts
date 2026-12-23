import type { McpServerSpec } from './index.js';

// ---------------------------------------------------------------------------
// Kiro CLI (`kiro-cli`) configuration surfaces (.kiro/agents, steering, hooks)
// ---------------------------------------------------------------------------

export type KiroScope = 'project' | 'global';
export type KiroAgentEngine = 'v1' | 'v2' | 'v3';
export type KiroOutputFormat = 'stream-json' | 'text';

export interface KiroMcpServerSpec extends McpServerSpec {
  autoApprove?: string[];
}

export interface KiroCustomAgentSpec {
  name: string;
  description?: string;
  prompt: string;
  model?: string;
  tools?: string[];
  scope?: KiroScope;
}

export interface KiroSteeringSpec {
  id: string;
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
}

export interface KiroHookEntry {
  name: string;
  trigger: string;
  matcher?: string;
  action: {
    type: 'command';
    command: string;
  };
}

export interface KiroHookFileSpec {
  id: string;
  version: 'v1';
  hooks: KiroHookEntry[];
  scope?: KiroScope;
}

/** Unified bundle for exporting/previewing a `.kiro/` configuration pack. */
export interface KiroConfigPack {
  agents?: KiroCustomAgentSpec[];
  steering?: KiroSteeringSpec[];
  hooks?: KiroHookFileSpec[];
  mcpServers?: KiroMcpServerSpec[];
}

// ---------------------------------------------------------------------------
// `kiro-cli chat --no-interactive` run options
// ---------------------------------------------------------------------------

export interface KiroRunOptions {
  /** Custom agent name (`--agent`). */
  agent?: string;
  /** Pre-approved tool patterns (`--trust-tools`). */
  trustTools?: string[];
  /** Auto-approve all tools (`--trust-all-tools` — gated behind `allowUnsafeModes`). */
  trustAllTools?: boolean;
  /** Enable local command sandbox (`--sandbox`). */
  sandbox?: boolean;
  /** Exit with code 3 if any MCP server fails to start (`--require-mcp-startup`). */
  requireMcpStartup?: boolean;
  /** Output format (`--output-format`). */
  outputFormat?: KiroOutputFormat;
  /** Agent engine harness (`v1` / `v2` / `v3`). */
  agentEngine?: KiroAgentEngine;
}
