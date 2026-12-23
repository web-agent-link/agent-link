import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildAgyArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const args = ['-p', req.prompt];
  if (req.agy?.outputFormat) {
    args.push('--output-format', req.agy.outputFormat);
  }
  return { args };
}

export function createAgyStreamParser(emit: (event: AgentStreamEvent) => void): LineStreamParser {
  return {
    pushStdoutLine(line: string) {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (trimmed.startsWith('{')) {
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof obj.response === 'string') {
            emit({ type: 'delta', text: obj.response });
            return;
          }
          if (typeof obj.result === 'string') {
            emit({ type: 'delta', text: obj.result });
            return;
          }
          if (typeof obj.text === 'string') {
            emit({ type: 'delta', text: obj.text });
            return;
          }
          if (typeof obj.error === 'string') {
            emit({ type: 'error', code: 'EXEC_FAILED', message: obj.error });
            return;
          }
        } catch {
          // Fall through to raw text output.
        }
      }
      emit({ type: 'delta', text: `${line}\n` });
    },
    pushStderrLine(line: string) {
      if (line.trim()) emit({ type: 'stderr', text: `${line}\n` });
    },
  };
}
