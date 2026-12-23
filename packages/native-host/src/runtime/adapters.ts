import type {
  AgentInfo,
  AgentStreamEvent,
  PermissionMode,
} from '@web-agent-link/protocol';
import {
  probeVersion,
  resolveAgentExecutable,
  type ResolvedExecutable,
} from './resolve-bin.js';
import { buildClaudeArgs, createClaudeStreamParser } from './claude.js';
import { buildCodexArgs, createCodexStreamParser } from './codex.js';
import { buildCopilotArgs, createCopilotStreamParser } from './copilot.js';
import { buildGeminiArgs, createGeminiStreamParser } from './gemini.js';
import { buildAgyArgs, createAgyStreamParser } from './agy.js';
import { buildCursorArgs, createCursorStreamParser } from './cursor.js';
import { buildKiroArgs, createKiroStreamParser } from './kiro.js';
import { buildGrokArgs, createGrokStreamParser } from './grok.js';
import { buildOpenCodeArgs, createOpenCodeStreamParser } from './opencode.js';
import type {
  AgentAdapter,
  BuiltCommand,
  LineStreamParser,
  NormalizedRunRequest,
} from './types.js';

const DEFAULT_MODES: PermissionMode[] = ['read-only', 'default', 'workspace-write'];

function createPlainTextParser(emit: (event: AgentStreamEvent) => void): LineStreamParser {
  return {
    pushStdoutLine(line: string) {
      emit({ type: 'delta', text: `${line}\n` });
    },
    pushStderrLine(line: string) {
      if (line.trim()) emit({ type: 'stderr', text: `${line}\n` });
    },
  };
}

function makeCliAdapter(spec: {
  id: string;
  label: string;
  command: string;
  capabilities: AgentAdapter['capabilities'];
  buildArgs: (req: NormalizedRunRequest) => { args: string[]; stdinText?: string };
  parser: (emit: (event: AgentStreamEvent) => void, sessionId: string) => LineStreamParser;
}): AgentAdapter {
  return {
    id: spec.id,
    label: spec.label,
    capabilities: spec.capabilities,
    async detect(): Promise<AgentInfo | null> {
      const resolved = resolveAgentExecutable(spec.command);
      if (!resolved) return null;
      return {
        id: spec.id,
        label: spec.label,
        executable: resolved.originalPath,
        version: probeVersion(resolved),
        available: true,
        capabilities: spec.capabilities,
        permissionModes: DEFAULT_MODES,
      };
    },
    buildCommand(resolved: ResolvedExecutable, req: NormalizedRunRequest): BuiltCommand {
      const built = spec.buildArgs(req);
      return {
        executable: resolved.executable,
        args: [...resolved.baseArgs, ...built.args],
        stdinText: built.stdinText,
      };
    },
    createParser: spec.parser,
  };
}

export function createBuiltinAdapters(): AgentAdapter[] {
  const claude = makeCliAdapter({
    id: 'claude',
    label: 'Claude Code',
    command: 'claude',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildClaudeArgs,
    parser: createClaudeStreamParser,
  });

  const codex = makeCliAdapter({
    id: 'codex',
    label: 'OpenAI Codex',
    command: 'codex',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildCodexArgs,
    parser: createCodexStreamParser,
  });

  const copilot = makeCliAdapter({
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    command: 'copilot',
    capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildCopilotArgs,
    parser: createCopilotStreamParser,
  });

  const gemini = makeCliAdapter({
    id: 'gemini',
    label: 'Gemini CLI',
    command: 'gemini',
    capabilities: { acp: true, skills: true, mcp: true, resume: false, streamingJson: true },
    buildArgs: buildGeminiArgs,
    parser: createGeminiStreamParser,
  });

  const opencode = makeCliAdapter({
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildOpenCodeArgs,
    parser: createOpenCodeStreamParser,
  });

  const agy = makeCliAdapter({
    id: 'agy',
    label: 'Google Antigravity CLI',
    command: 'agy',
    capabilities: { acp: false, skills: true, mcp: true, resume: false, streamingJson: false },
    buildArgs: buildAgyArgs,
    parser: (emit) => createAgyStreamParser(emit),
  });

  const cursor = makeCliAdapter({
    id: 'cursor',
    label: 'Cursor CLI',
    command: 'cursor-agent',
    capabilities: { acp: false, skills: false, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildCursorArgs,
    parser: createCursorStreamParser,
  });

  const kiro = makeCliAdapter({
    id: 'kiro',
    label: 'Kiro CLI',
    command: 'kiro-cli',
    capabilities: { acp: true, skills: false, mcp: true, resume: false, streamingJson: true },
    buildArgs: buildKiroArgs,
    parser: (emit) => createKiroStreamParser(emit),
  });

  const grok = makeCliAdapter({
    id: 'grok',
    label: 'Grok Build',
    command: 'grok',
    capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs: buildGrokArgs,
    parser: createGrokStreamParser,
  });

  return [claude, codex, copilot, gemini, opencode, agy, cursor, kiro, grok];
}

export function createCustomAdapters(
  defs: Array<{ id: string; label: string; command: string; argsTemplate: string[] }>,
): AgentAdapter[] {
  return defs.map((def) =>
    makeCliAdapter({
      id: def.id,
      label: def.label,
      command: def.command,
      capabilities: { acp: false, skills: false, mcp: false, resume: false, streamingJson: false },
      buildArgs(req) {
        const args = def.argsTemplate.map((tok) =>
          tok
            .replaceAll('{prompt}', req.prompt)
            .replaceAll('{cwd}', req.cwd)
            .replaceAll('{model}', req.model ?? ''),
        );
        return { args };
      },
      parser: (emit) => createPlainTextParser(emit),
    }),
  );
}
