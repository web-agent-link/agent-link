import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildCopilotArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.copilot;
  const outputFormat = opts?.outputFormat ?? 'json';
  const args = ['-p', req.prompt, '--output-format', outputFormat];

  if (req.model) args.push('--model', req.model);
  if (req.agentSessionId) args.push(`--resume=${req.agentSessionId}`);
  if (opts?.agent) args.push(`--agent=${opts.agent}`);

  if (opts?.allowTools?.length) {
    for (const rule of opts.allowTools) {
      if (rule.trim()) args.push('--allow-tool', rule.trim());
    }
  }
  if (opts?.denyTools?.length) {
    for (const rule of opts.denyTools) {
      if (rule.trim()) args.push('--deny-tool', rule.trim());
    }
  }
  if (opts?.allowAll && req.allowUnsafeModes) {
    args.push('--allow-all');
  }
  if (req.mcpConfigFile) {
    args.push('--additional-mcp-config', `@${req.mcpConfigFile}`);
  } else if (opts?.additionalMcpConfig) {
    args.push('--additional-mcp-config', JSON.stringify(opts.additionalMcpConfig));
  }

  return { args };
}

export function createCopilotStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
): LineStreamParser {
  const toolNamesById = new Map<string, string>();
  const streamedMessageIds = new Set<string>();
  let sawMessageDelta = false;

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
        const data =
          typeof obj.data === 'object' && obj.data !== null
            ? (obj.data as Record<string, unknown>)
            : undefined;

        const agentSessionId =
          typeof obj.sessionId === 'string'
            ? obj.sessionId
            : typeof data?.sessionId === 'string'
              ? data.sessionId
              : undefined;
        if (agentSessionId) {
          emit({ type: 'session', sessionId, agentSessionId });
        }

        const messageId = typeof data?.messageId === 'string' ? data.messageId : undefined;

        if (obj.type === 'assistant.message_delta' && typeof data?.deltaContent === 'string') {
          sawMessageDelta = true;
          if (messageId) streamedMessageIds.add(messageId);
          emit({ type: 'delta', text: data.deltaContent });
          return;
        }
        if (obj.type === 'assistant.message' && typeof data?.content === 'string') {
          const alreadyStreamed = messageId
            ? streamedMessageIds.has(messageId)
            : sawMessageDelta;
          if (!alreadyStreamed) {
            emit({ type: 'delta', text: data.content });
          }
          if (messageId) {
            streamedMessageIds.delete(messageId);
          } else {
            sawMessageDelta = false;
          }
          return;
        }
        if (obj.type === 'tool.execution_start') {
          sawMessageDelta = false;
          const toolUseId = typeof data?.toolCallId === 'string' ? data.toolCallId : undefined;
          const name =
            typeof data?.toolName === 'string'
              ? data.toolName
              : typeof data?.name === 'string'
                ? data.name
                : 'tool';
          if (toolUseId) toolNamesById.set(toolUseId, name);
          emit({
            type: 'tool_use',
            name,
            ...(toolUseId ? { toolUseId } : {}),
            ...(data?.arguments !== undefined ? { input: data.arguments } : {}),
          });
          return;
        }
        if (obj.type === 'tool.execution_complete') {
          const toolUseId = typeof data?.toolCallId === 'string' ? data.toolCallId : undefined;
          const name =
            (toolUseId && toolNamesById.get(toolUseId)) ||
            (typeof data?.toolName === 'string' ? data.toolName : 'tool');
          const ok = data?.success !== false && !data?.error;
          const output =
            typeof data?.result === 'string'
              ? data.result.slice(0, 1000)
              : typeof data?.output === 'string'
                ? data.output.slice(0, 1000)
                : undefined;
          emit({
            type: 'tool_result',
            name,
            ...(toolUseId ? { toolUseId } : {}),
            ok,
            ...(output !== undefined ? { output } : {}),
          });
          return;
        }
        if (obj.type === 'assistant.task_complete' || obj.type === 'assistant.turn_end') {
          sawMessageDelta = false;
          streamedMessageIds.clear();
          emit({ type: 'result_meta', isError: false });
          return;
        }
        if (obj.type === 'session.start') {
          return;
        }
        if (typeof obj.text === 'string') {
          emit({ type: 'delta', text: obj.text });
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
