import type {
  AgentCapabilities,
  AgentId,
  AgentInfo,
  AgentStreamEvent,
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
  readonly capabilities: AgentCapabilities;
  detect(): Promise<AgentInfo | null>;
  buildCommand(resolved: ResolvedExecutable, req: NormalizedRunRequest): BuiltCommand;
  createParser(emit: (event: AgentStreamEvent) => void, sessionId: string): LineStreamParser;
}
