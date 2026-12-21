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

function createJsonLineParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
  agentId: 'claude' | 'codex' | 'copilot',
): LineStreamParser {
  return {
    pushStdoutLine(line: string) {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!trimmed.startsWith('{')) {
        emit({ type: 'delta', text: `${line}\n` });
        return;
      }

      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;

        if (agentId === 'claude') {
          if (typeof obj.session_id === 'string') {
            emit({ type: 'session', sessionId, agentSessionId: obj.session_id });
          }
          if (obj.type === 'assistant' && typeof obj.message === 'object' && obj.message !== null) {
            const msg = obj.message as { content?: Array<Record<string, unknown>> };
            for (const block of msg.content ?? []) {
              if (block.type === 'text' && typeof block.text === 'string') {
                emit({ type: 'delta', text: block.text });
              } else if (block.type === 'tool_use' && typeof block.name === 'string') {
                emit({ type: 'tool_use', name: block.name });
              }
            }
            return;
          }
          if (obj.type === 'stream_event' && typeof obj.event === 'object' && obj.event !== null) {
            const ev = obj.event as { delta?: { type?: string; text?: string } };
            if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
              emit({ type: 'delta', text: ev.delta.text });
            }
            return;
          }
          if (obj.type === 'result' && typeof obj.result === 'string') {
            // Avoid duplicating streamed deltas when result just summarizes them; emit only if non-empty final summary.
            return;
          }
          return;
        }

        if (agentId === 'codex') {
          if (typeof obj.thread_id === 'string') {
            emit({ type: 'session', sessionId, agentSessionId: obj.thread_id });
          }
          const item = obj.item as Record<string, unknown> | undefined;
          if (obj.type === 'item.completed' && item) {
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              emit({ type: 'delta', text: `${item.text}\n` });
            } else if (item.type === 'command_execution') {
              emit({
                type: 'tool_result',
                name: 'shell',
                ok: item.exit_code === 0,
                summary: typeof item.command === 'string' ? item.command : undefined,
              });
            }
            return;
          }
          if (obj.type === 'item.started' && item?.type === 'command_execution') {
            emit({
              type: 'tool_use',
              name: 'shell',
              summary: typeof item.command === 'string' ? item.command : undefined,
            });
            return;
          }
          return;
        }

        if (agentId === 'copilot') {
          if (typeof obj.sessionId === 'string') {
            emit({ type: 'session', sessionId, agentSessionId: obj.sessionId });
          }
          const data = obj.data as Record<string, unknown> | undefined;
          if (obj.type === 'assistant.message_delta' && typeof data?.deltaContent === 'string') {
            emit({ type: 'delta', text: data.deltaContent });
            return;
          }
          if (obj.type === 'assistant.message' && typeof data?.content === 'string') {
            emit({ type: 'delta', text: data.content });
            return;
          }
          if (typeof obj.text === 'string') {
            emit({ type: 'delta', text: obj.text });
            return;
          }
          return;
        }
      } catch {
        emit({ type: 'delta', text: `${line}\n` });
      }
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
    buildArgs(req) {
      const perm =
        req.permissionMode === 'workspace-write'
          ? 'acceptEdits'
          : req.permissionMode === 'default'
            ? 'manual'
            : 'plan';
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--include-partial-messages',
        '--permission-mode', perm,
      ];
      if (req.model) args.push('--model', req.model);
      if (req.agentSessionId) args.push('--resume', req.agentSessionId);
      args.push(req.prompt);
      return { args };
    },
    parser: (emit, sessionId) => createJsonLineParser(emit, sessionId, 'claude'),
  });

  const codex = makeCliAdapter({
    id: 'codex',
    label: 'OpenAI Codex',
    command: 'codex',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs(req) {
      const sandbox = req.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
      const args = req.agentSessionId
        ? ['exec', 'resume', req.agentSessionId, '--json', '--skip-git-repo-check']
        : ['exec', '--json', '-s', sandbox, '-C', req.cwd, '--skip-git-repo-check'];
      if (req.model) args.push('-m', req.model);
      args.push(req.prompt);
      return { args };
    },
    parser: (emit, sessionId) => createJsonLineParser(emit, sessionId, 'codex'),
  });

  const copilot = makeCliAdapter({
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    command: 'copilot',
    capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true },
    buildArgs(req) {
      const args = ['-p', req.prompt, '--output-format', 'json'];
      if (req.model) args.push('--model', req.model);
      if (req.agentSessionId) args.push(`--resume=${req.agentSessionId}`);
      return { args };
    },
    parser: (emit, sessionId) => createJsonLineParser(emit, sessionId, 'copilot'),
  });

  const gemini = makeCliAdapter({
    id: 'gemini',
    label: 'Gemini CLI',
    command: 'gemini',
    capabilities: { acp: true, skills: true, mcp: true, resume: false, streamingJson: false },
    buildArgs(req) {
      const args = ['-p', req.prompt];
      if (req.permissionMode === 'read-only') args.push('-s');
      if (req.model) args.push('-m', req.model);
      return { args };
    },
    parser: (emit) => createPlainTextParser(emit),
  });

  const opencode = makeCliAdapter({
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: false },
    buildArgs(req) {
      const args = ['run'];
      if (req.model) args.push('--model', req.model);
      if (req.agentSessionId) args.push('--session', req.agentSessionId);
      args.push(req.prompt);
      return { args };
    },
    parser: (emit) => createPlainTextParser(emit),
  });

  return [claude, codex, copilot, gemini, opencode];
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
