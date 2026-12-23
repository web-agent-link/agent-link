import type { McpServerSpec, Scope, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// GitHub Copilot CLI configuration surfaces (.github/agents, instructions, hooks)
// ---------------------------------------------------------------------------

export type CopilotAgentScope = Exclude<Scope, 'session'>;
export type CopilotMcpScope = 'project' | 'github' | 'global';
export type CopilotOutputFormat = 'json' | 'text';

export interface CopilotCustomAgentSpec {
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
  scope?: CopilotAgentScope;
}

export type CopilotInstructionsTarget = '.github/copilot-instructions.md' | 'AGENTS.md';

export interface CopilotInstructionsSpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: CopilotInstructionsTarget;
}

export type CopilotHookEvent =
  | 'preToolUse'
  | 'postToolUse'
  | 'sessionStart'
  | 'sessionEnd'
  | 'userPromptSubmitted'
  | (string & {});

export interface CopilotHookSpec {
  event: CopilotHookEvent;
  command: string;
  timeout?: number;
}

/** Unified bundle for exporting/previewing a `.github/` Copilot configuration pack. */
export interface CopilotConfigPack {
  instructions?: CopilotInstructionsSpec[];
  customAgents?: CopilotCustomAgentSpec[];
  hooks?: CopilotHookSpec[];
  skills?: SkillBundle[];
  mcpServers?: McpServerSpec[];
  mcpScope?: CopilotMcpScope;
}

// ---------------------------------------------------------------------------
// Copilot CLI run options
// ---------------------------------------------------------------------------

export interface CopilotRunOptions {
  /** Custom agent name (`--agent=<name>`). */
  agent?: string;
  /** Explicitly allowed tool patterns (`--allow-tool`, e.g. `Kind(argument)`). */
  allowTools?: string[];
  /** Explicitly denied tool patterns (`--deny-tool`; deny always overrides allow). */
  denyTools?: string[];
  /** Auto-approve all tools (`--allow-all` — gated behind host `allowUnsafeModes`). */
  allowAll?: boolean;
  /** Inline MCP config JSON (`--additional-mcp-config`). */
  additionalMcpConfig?: Record<string, unknown>;
  /** Output format (`--output-format`, defaults to `json`). */
  outputFormat?: CopilotOutputFormat;
}
