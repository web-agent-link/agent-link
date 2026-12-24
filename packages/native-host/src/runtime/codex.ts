import type { AgentStreamEvent } from '@web-agent-link/protocol';
import {
  STDIN_PROMPT_THRESHOLD_BYTES,
  type BuiltCommand,
  type LineStreamParser,
  type NormalizedRunRequest,
} from './types.js';

export function buildCodexArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.codex;
  const skipGitCheck = opts?.skipGitRepoCheck !== false;

  let sandbox = req.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
  if (opts?.sandboxMode) {
    if (opts.sandboxMode === 'danger-full-access' && !req.allowUnsafeModes) {
      // Never emit danger-full-access unless host config explicitly permits unsafe modes.
      sandbox = req.permissionMode === 'workspace-write' ? 'workspace-write' : 'read-only';
    } else {
      sandbox = opts.sandboxMode;
    }
  }

  let args: string[];
  if (req.agentSessionId) {
    args = ['exec', 'resume', req.agentSessionId, '--json'];
    if (skipGitCheck) args.push('--skip-git-repo-check');
  } else if (opts?.resumeLast) {
    args = ['exec', 'resume', '--last', '--json'];
    if (skipGitCheck) args.push('--skip-git-repo-check');
  } else {
    args = ['exec', '--json', '-s', sandbox, '-C', req.cwd];
    if (skipGitCheck) args.push('--skip-git-repo-check');
  }

  if (opts?.profile) args.push('--profile', opts.profile);
  if (req.model) args.push('-m', req.model);
  if (opts?.outputSchema) args.push('--output-schema', opts.outputSchema);
  if (opts?.outputLastMessage) args.push('-o', opts.outputLastMessage);
  if (opts?.images?.length) {
    for (const img of opts.images) {
      if (img.trim()) args.push('-i', img.trim());
    }
  }
  if (opts?.addDirs?.length) {
    for (const dir of opts.addDirs) {
      if (dir.trim()) args.push('--add-dir', dir.trim());
    }
  }

  if (Buffer.byteLength(req.prompt, 'utf8') > STDIN_PROMPT_THRESHOLD_BYTES) {
    args.push('-');
    return { args, stdinText: req.prompt };
  }
  args.push(req.prompt);
  return { args };
}

export function createCodexStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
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

        if (typeof obj.thread_id === 'string') {
          emit({ type: 'session', sessionId, agentSessionId: obj.thread_id });
        }

        if (obj.type === 'turn.completed') {
          const usage =
            typeof obj.usage === 'object' && obj.usage !== null
              ? (obj.usage as Record<string, unknown>)
              : undefined;
          emit({
            type: 'result_meta',
            isError: false,
            ...(usage
              ? {
                  usage: {
                    ...(typeof usage.input_tokens === 'number'
                      ? { inputTokens: usage.input_tokens }
                      : {}),
                    ...(typeof usage.output_tokens === 'number'
                      ? { outputTokens: usage.output_tokens }
                      : {}),
                    ...(typeof usage.cached_input_tokens === 'number'
                      ? { cacheReadInputTokens: usage.cached_input_tokens }
                      : {}),
                  },
                }
              : {}),
          });
          return;
        }

        if (obj.type === 'turn.failed' || obj.type === 'error') {
          const errObj =
            typeof obj.error === 'object' && obj.error !== null
              ? (obj.error as Record<string, unknown>)
              : undefined;
          const message =
            typeof obj.message === 'string'
              ? obj.message
              : typeof errObj?.message === 'string'
                ? errObj.message
                : 'Codex turn failed';
          emit({ type: 'error', code: 'EXEC_FAILED', message });
          return;
        }

        const item = obj.item as Record<string, unknown> | undefined;
        if (!item) return;

        if (obj.type === 'item.started') {
          if (item.type === 'command_execution') {
            emit({
              type: 'tool_use',
              name: 'shell',
              ...(typeof item.id === 'string' ? { toolUseId: item.id } : {}),
              summary: typeof item.command === 'string' ? item.command : undefined,
            });
          } else if (item.type === 'mcp_tool_call') {
            const name =
              typeof item.tool === 'string'
                ? item.tool
                : typeof item.name === 'string'
                  ? item.name
                  : 'mcp_tool';
            emit({
              type: 'tool_use',
              name,
              ...(typeof item.id === 'string' ? { toolUseId: item.id } : {}),
              ...(item.arguments !== undefined ? { input: item.arguments } : {}),
            });
          }
          return;
        }

        if (obj.type === 'item.completed') {
          if (item.type === 'agent_message' && typeof item.text === 'string') {
            emit({ type: 'delta', text: `${item.text}\n` });
          } else if (item.type === 'reasoning' && typeof item.text === 'string') {
            emit({ type: 'thinking', text: item.text });
          } else if (item.type === 'command_execution') {
            emit({
              type: 'tool_result',
              name: 'shell',
              ...(typeof item.id === 'string' ? { toolUseId: item.id } : {}),
              ok: item.exit_code === 0,
              summary: typeof item.command === 'string' ? item.command : undefined,
              ...(typeof item.aggregated_output === 'string'
                ? { output: item.aggregated_output.slice(0, 1000) }
                : {}),
            });
          } else if (item.type === 'mcp_tool_call') {
            const name =
              typeof item.tool === 'string'
                ? item.tool
                : typeof item.name === 'string'
                  ? item.name
                  : 'mcp_tool';
            const ok = item.status !== 'failed' && !item.error;
            emit({
              type: 'tool_result',
              name,
              ...(typeof item.id === 'string' ? { toolUseId: item.id } : {}),
              ok,
              ...(typeof item.result === 'string' ? { output: item.result.slice(0, 1000) } : {}),
            });
          } else if (item.type === 'file_change') {
            const changes = Array.isArray(item.changes) ? item.changes : [];
            const summary = changes
              .map((c) => (c && typeof c === 'object' && 'path' in c ? String(c.path) : ''))
              .filter(Boolean)
              .join(', ');
            emit({
              type: 'tool_result',
              name: 'file_change',
              ...(typeof item.id === 'string' ? { toolUseId: item.id } : {}),
              ok: item.status !== 'failed',
              ...(summary ? { summary } : {}),
            });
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
