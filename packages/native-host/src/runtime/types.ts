import type {
  AgentCapabilities,
  AgentId,
  AgentInfo,
  AgentStreamEvent,
  ClaudeRunOptions,
  CodexRunOptions,
  CopilotRunOptions,
  GeminiRunOptions,
  AgyRunOptions,
  CursorRunOptions,
  KiroRunOptions,
  GrokRunOptions,
  OpenCodeRunOptions,
  PermissionMode,
} from '@web-agent-link/protocol';
import type { ResolvedExecutable } from './resolve-bin.js';

export interface NormalizedRunRequest {
  runId: string;
  sessionId: string;
  agentSessionId?: string;
  prompt: string;
  cwd: string;
  model?: string;
  permissionMode: PermissionMode;
  allowUnsafeModes?: boolean;
  /** Path to an ephemeral 0600 JSON MCP config file written by NativeHostRouter. */
  mcpConfigFile?: string;
  /** Path to staged session skills directory for the active sessionKey. */
  sessionSkillsDir?: string;
  claude?: ClaudeRunOptions;
  codex?: CodexRunOptions;
  copilot?: CopilotRunOptions;
  opencode?: OpenCodeRunOptions;
  gemini?: GeminiRunOptions;
  agy?: AgyRunOptions;
  cursor?: CursorRunOptions;
  kiro?: KiroRunOptions;
  grok?: GrokRunOptions;
}

export interface BuiltCommand {
  executable: string;
  args: string[];
  stdinText?: string;
}

export interface LineStreamParser {
  pushStdoutLine(line: string): void;
  pushStderrLine(line: string): void;
}

export interface AgentAdapter {
  readonly id: AgentId;
  readonly label: string;
  readonly command: string;
  readonly capabilities: AgentCapabilities;
  detect(options?: { refresh?: boolean }): Promise<AgentInfo | null>;
  buildCommand(resolved: ResolvedExecutable, req: NormalizedRunRequest): BuiltCommand;
  createParser(emit: (event: AgentStreamEvent) => void, sessionId: string): LineStreamParser;
}
