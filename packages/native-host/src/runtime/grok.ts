import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildGrokArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.grok;
  const outputFormat = opts?.outputFormat ?? 'streaming-json';
  const args = ['-p', req.prompt, '--output-format', outputFormat];

  if (req.model) args.push('--model', req.model);
  if (req.agentSessionId) {
    args.push('-r', req.agentSessionId);
  } else if (opts?.continueLast) {
    args.push('-c');
  }
  if (opts?.worktree) args.push('-w', opts.worktree);
  if (opts?.sandbox) args.push('--sandbox', opts.sandbox);
  if (opts?.deny?.length) {
    for (const pattern of opts.deny) {
      if (pattern.trim()) args.push('--deny', pattern.trim());
    }
  }
  if (typeof opts?.maxTurns === 'number' && Number.isInteger(opts.maxTurns) && opts.maxTurns >= 1) {
    args.push('--max-turns', String(opts.maxTurns));
  }
  if (opts?.trust && req.allowUnsafeModes) args.push('--trust');
  if (opts?.yolo && req.allowUnsafeModes) args.push('--yolo');

  return { args };
}

export function createGrokStreamParser(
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
        if (typeof obj.session_id === 'string') {
          emit({ type: 'session', sessionId, agentSessionId: obj.session_id });
        }
        if (typeof obj.text === 'string') {
          emit({ type: 'delta', text: obj.text });
          return;
        }
        if (obj.type === 'tool_use' && typeof obj.name === 'string') {
          emit({ type: 'tool_use', name: obj.name });
          return;
        }
        if (obj.type === 'tool_result' && typeof obj.name === 'string') {
          emit({ type: 'tool_result', name: obj.name, ok: obj.ok !== false });
          return;
        }
        if (obj.type === 'error' && typeof obj.message === 'string') {
          emit({ type: 'error', code: 'EXEC_FAILED', message: obj.message });
          return;
        }
        if (obj.type === 'result') {
          emit({ type: 'result_meta', isError: obj.is_error === true });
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
