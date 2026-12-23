import type { AgentStreamEvent } from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

export function buildKiroArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.kiro;
  const args = ['chat', '--no-interactive'];

  if (opts?.outputFormat) args.push('--output-format', opts.outputFormat);
  if (opts?.agent) args.push('--agent', opts.agent);
  if (req.model) args.push('--model', req.model);
  if (opts?.sandbox) args.push('--sandbox');
  if (opts?.requireMcpStartup) args.push('--require-mcp-startup');
  if (opts?.agentEngine) args.push('--agent-engine', opts.agentEngine);

  if (opts?.trustTools?.length) {
    args.push('--trust-tools', opts.trustTools.join(','));
  }
  if (opts?.trustAllTools && req.allowUnsafeModes) {
    args.push('--trust-all-tools');
  }

  args.push(req.prompt);
  return { args };
}

export function createKiroStreamParser(emit: (event: AgentStreamEvent) => void): LineStreamParser {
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
