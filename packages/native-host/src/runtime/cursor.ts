import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildCursorArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.cursor;
  const outputFormat = opts?.outputFormat ?? 'stream-json';
  const args = ['-p', req.prompt, '--output-format', outputFormat];

  if (outputFormat === 'stream-json' && opts?.streamPartialOutput !== false) {
    args.push('--stream-partial-output');
  }
  if (req.model) args.push('--model', req.model);
  if (req.agentSessionId) {
    args.push('--resume', req.agentSessionId);
  } else if (opts?.continueLast) {
    args.push('--continue');
  }
  if (opts?.approveMcps && req.allowUnsafeModes) {
    args.push('--approve-mcps');
  }

  return { args };
}

export function createCursorStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
): LineStreamParser {
  let sawStreamText = false;
  let accumulatedAssistantText = '';
  let assistantChunkCount = 0;

  const resetTurn = () => {
    sawStreamText = false;
    accumulatedAssistantText = '';
    assistantChunkCount = 0;
  };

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
        if (typeof obj.session_id === 'string') {
          emit({ type: 'session', sessionId, agentSessionId: obj.session_id });
        }

        if (obj.type === 'stream_event' && typeof obj.event === 'object' && obj.event !== null) {
          const ev = obj.event as { type?: string; delta?: { type?: string; text?: string } };
          if (ev.type === 'message_start') {
            resetTurn();
            return;
          }
          if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            sawStreamText = true;
            emit({ type: 'delta', text: ev.delta.text });
          }
          return;
        }

        if (obj.type === 'assistant' && typeof obj.message === 'object' && obj.message !== null) {
          const msg = obj.message as { model?: unknown; content?: Array<Record<string, unknown>> };
          const isSynthetic = msg.model === '<synthetic>';
          const texts = (msg.content ?? [])
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text as string);
          if (texts.length === 0) return;

          const combined = texts.join('');
          if (sawStreamText && !isSynthetic) {
            return;
          }
          // Cursor `--stream-partial-output` emits partial assistant text events followed by a
          // final summary `assistant` event repeating the exact accumulated text.
          if (!isSynthetic && assistantChunkCount >= 1 && combined.length > 0 && combined === accumulatedAssistantText) {
            return;
          }
          assistantChunkCount += 1;
          accumulatedAssistantText += combined;
          for (const text of texts) {
            emit({ type: 'delta', text });
          }
          return;
        }
        if (obj.type === 'tool_call') {
          resetTurn();
          const tc = obj.tool_call as Record<string, unknown> | undefined;
          const name = typeof tc?.name === 'string' ? tc.name : 'tool';
          if (obj.subtype === 'completed') {
            emit({ type: 'tool_result', name, ok: true });
          } else {
            emit({ type: 'tool_use', name });
          }
          return;
        }
        if (obj.type === 'result') {
          resetTurn();
          emit({ type: 'result_meta', isError: obj.is_error === true });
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
