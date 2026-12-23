import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildOpenCodeArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.opencode;
  const args = ['run'];

  if (opts?.format) args.push('--format', opts.format);
  if (req.model) args.push('--model', req.model);
  if (req.agentSessionId) {
    args.push('--session', req.agentSessionId);
  } else if (opts?.continueLast) {
    args.push('--continue');
  }
  if (opts?.agent) args.push('--agent', opts.agent);
  if (opts?.files?.length) {
    for (const file of opts.files) {
      if (file.trim()) args.push('-f', file.trim());
    }
  }
  if (opts?.share) args.push('--share');
  if (opts?.attach) args.push('--attach');
  if (opts?.auto && req.allowUnsafeModes) args.push('--auto');
  if (opts?.standalone) args.push('--standalone');

  args.push(req.prompt);
  return { args };
}

export function createOpenCodeStreamParser(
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
        const agentSessionId =
          typeof obj.sessionID === 'string'
            ? obj.sessionID
            : typeof obj.session_id === 'string'
              ? obj.session_id
              : undefined;
        if (agentSessionId) {
          emit({ type: 'session', sessionId, agentSessionId });
        }

        const part =
          typeof obj.part === 'object' && obj.part !== null
            ? (obj.part as Record<string, unknown>)
            : undefined;

        if (obj.type === 'text' && typeof part?.text === 'string') {
          emit({ type: 'delta', text: part.text });
          return;
        }
        if (obj.type === 'reasoning' && typeof part?.text === 'string') {
          emit({ type: 'thinking', text: part.text });
          return;
        }
        if (obj.type === 'tool_use' && part) {
          const name = typeof part.tool === 'string' ? part.tool : 'tool';
          const toolUseId = typeof part.callID === 'string' ? part.callID : undefined;
          const state =
            typeof part.state === 'object' && part.state !== null
              ? (part.state as Record<string, unknown>)
              : undefined;
          if (state?.status === 'completed' || state?.status === 'error') {
            emit({
              type: 'tool_result',
              name,
              ...(toolUseId ? { toolUseId } : {}),
              ok: state.status === 'completed',
              ...(typeof state.output === 'string' ? { output: state.output.slice(0, 1000) } : {}),
            });
          } else {
            emit({
              type: 'tool_use',
              name,
              ...(toolUseId ? { toolUseId } : {}),
              ...(state?.input !== undefined ? { input: state.input } : {}),
            });
          }
          return;
        }
        if (obj.type === 'step_finish') {
          const tokens =
            typeof part?.tokens === 'object' && part.tokens !== null
              ? (part.tokens as Record<string, unknown>)
              : undefined;
          emit({
            type: 'result_meta',
            isError: false,
            ...(typeof part?.cost === 'number' ? { totalCostUsd: part.cost } : {}),
            ...(tokens
              ? {
                  usage: {
                    ...(typeof tokens.input === 'number' ? { inputTokens: tokens.input } : {}),
                    ...(typeof tokens.output === 'number' ? { outputTokens: tokens.output } : {}),
                  },
                }
              : {}),
          });
          return;
        }
        if (obj.type === 'error') {
          const errObj =
            typeof obj.error === 'object' && obj.error !== null
              ? (obj.error as Record<string, unknown>)
              : undefined;
          const message =
            typeof errObj?.message === 'string'
              ? errObj.message
              : typeof obj.message === 'string'
                ? obj.message
                : 'OpenCode run error';
          emit({ type: 'error', code: 'EXEC_FAILED', message });
          return;
        }
        if (typeof obj.text === 'string') {
          emit({ type: 'delta', text: obj.text });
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
