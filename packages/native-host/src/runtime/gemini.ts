import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildGeminiArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.gemini;
  const args = ['-p', req.prompt];

  const useSandbox = opts?.sandbox ?? req.permissionMode === 'read-only';
  if (useSandbox) args.push('-s');
  if (req.model) args.push('-m', req.model);
  if (opts?.outputFormat) args.push('--output-format', opts.outputFormat);

  if (opts?.approvalMode) {
    if (opts.approvalMode !== 'yolo' || req.allowUnsafeModes) {
      args.push('--approval-mode', opts.approvalMode);
    }
  } else if (opts?.yolo && req.allowUnsafeModes) {
    args.push('--yolo');
  }

  if (opts?.includeDirectories?.length) {
    const dirs = opts.includeDirectories.map((d) => d.trim()).filter(Boolean).slice(0, 5);
    if (dirs.length > 0) {
      args.push('--include-directories', dirs.join(','));
    }
  }

  return { args };
}

export function createGeminiStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
): LineStreamParser {
  const toolNamesById = new Map<string, string>();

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

        if (obj.type === 'init') {
          if (typeof obj.session_id === 'string') {
            emit({ type: 'session', sessionId, agentSessionId: obj.session_id });
          }
          emit({
            type: 'init',
            ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
          });
          return;
        }

        if (obj.type === 'message' && obj.role === 'assistant' && typeof obj.content === 'string') {
          emit({ type: 'delta', text: obj.content });
          return;
        }

        if (obj.type === 'tool_use') {
          const name = typeof obj.tool_name === 'string' ? obj.tool_name : 'tool';
          const toolUseId = typeof obj.tool_id === 'string' ? obj.tool_id : undefined;
          if (toolUseId) toolNamesById.set(toolUseId, name);
          emit({
            type: 'tool_use',
            name,
            ...(toolUseId ? { toolUseId } : {}),
            ...(obj.parameters !== undefined ? { input: obj.parameters } : {}),
          });
          return;
        }

        if (obj.type === 'tool_result') {
          const toolUseId = typeof obj.tool_id === 'string' ? obj.tool_id : undefined;
          const name = (toolUseId && toolNamesById.get(toolUseId)) || 'tool';
          const output = typeof obj.output === 'string' ? obj.output.slice(0, 1000) : undefined;
          emit({
            type: 'tool_result',
            name,
            ...(toolUseId ? { toolUseId } : {}),
            ok: obj.status === 'success',
            ...(output !== undefined ? { output } : {}),
          });
          return;
        }

        if (obj.type === 'error') {
          const message = typeof obj.message === 'string' ? obj.message : 'Gemini CLI error';
          emit({ type: 'error', code: 'EXEC_FAILED', message });
          return;
        }

        if (obj.type === 'result') {
          const stats =
            typeof obj.stats === 'object' && obj.stats !== null
              ? (obj.stats as Record<string, unknown>)
              : undefined;
          emit({
            type: 'result_meta',
            isError: obj.status !== 'success',
            ...(typeof stats?.total_cost_usd === 'number'
              ? { totalCostUsd: stats.total_cost_usd }
              : {}),
            ...(stats
              ? {
                  usage: {
                    ...(typeof stats.input_tokens === 'number'
                      ? { inputTokens: stats.input_tokens }
                      : {}),
                    ...(typeof stats.output_tokens === 'number'
                      ? { outputTokens: stats.output_tokens }
                      : {}),
                  },
                }
              : {}),
          });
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
