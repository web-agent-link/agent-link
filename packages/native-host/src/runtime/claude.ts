import type {
  AgentStreamEvent,
  ClaudeMcpServerStatus,
  ClaudePermissionDenial,
  ClaudeUsageMetrics,
} from '@web-agent-link/protocol';
import type { BuiltCommand, LineStreamParser, NormalizedRunRequest } from './types.js';

function mapBasePermissionMode(mode: NormalizedRunRequest['permissionMode']): string {
  if (mode === 'workspace-write') return 'acceptEdits';
  if (mode === 'default') return 'default';
  return 'plan';
}

function summarizeOutput(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.length > 1000 ? `${content.slice(0, 1000)}…` : content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          return item.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    if (!texts) return undefined;
    return texts.length > 1000 ? `${texts.slice(0, 1000)}…` : texts;
  }
  return undefined;
}

export function buildClaudeArgs(req: NormalizedRunRequest): Omit<BuiltCommand, 'executable'> {
  const opts = req.claude;
  let perm = mapBasePermissionMode(req.permissionMode);

  if (opts?.permissionModeOverride) {
    if (opts.permissionModeOverride === 'bypassPermissions' && !req.allowUnsafeModes) {
      // Never emit bypassPermissions unless host config explicitly permits unsafe modes.
      perm = mapBasePermissionMode(req.permissionMode);
    } else {
      perm = opts.permissionModeOverride;
    }
  }

  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode', perm,
  ];

  if (req.model) args.push('--model', req.model);

  const resumeId = req.agentSessionId;
  if (resumeId) {
    args.push('--resume', resumeId);
    if (opts?.forkSession) args.push('--fork-session');
  } else if (opts?.continueLast) {
    args.push('--continue');
  } else if (opts?.agentSessionId) {
    args.push('--session-id', opts.agentSessionId);
  }

  if (opts?.allowedTools?.length) {
    args.push('--allowedTools', opts.allowedTools.join(','));
  }
  if (opts?.disallowedTools?.length) {
    args.push('--disallowedTools', opts.disallowedTools.join(','));
  }
  if (opts?.tools) {
    args.push('--tools', opts.tools.join(','));
  }
  if (opts?.systemPrompt) {
    args.push('--system-prompt', opts.systemPrompt);
  }
  if (opts?.appendSystemPrompt) {
    args.push('--append-system-prompt', opts.appendSystemPrompt);
  }
  if (typeof opts?.maxTurns === 'number' && Number.isInteger(opts.maxTurns) && opts.maxTurns >= 1) {
    args.push('--max-turns', String(opts.maxTurns));
  }
  if (typeof opts?.maxBudgetUsd === 'number' && opts.maxBudgetUsd > 0) {
    args.push('--max-budget-usd', String(opts.maxBudgetUsd));
  }
  if (opts?.fallbackModel) {
    args.push('--fallback-model', opts.fallbackModel);
  }
  if (opts?.effort) {
    args.push('--effort', opts.effort);
  }
  if (opts?.jsonSchema) {
    args.push('--json-schema', JSON.stringify(opts.jsonSchema));
  }
  if (opts?.settingSources?.length) {
    args.push('--setting-sources', opts.settingSources.join(','));
  }
  if (opts?.bare) {
    args.push('--bare');
  }
  if (opts?.addDirs?.length) {
    for (const dir of opts.addDirs) {
      if (dir.trim()) args.push('--add-dir', dir.trim());
    }
  }
  if (req.sessionSkillsDir) {
    args.push('--add-dir', req.sessionSkillsDir);
  }
  if (req.mcpConfigFile) {
    args.push('--mcp-config', req.mcpConfigFile);
  } else if (opts?.inlineMcpConfig) {
    args.push('--mcp-config', JSON.stringify(opts.inlineMcpConfig));
  }
  if (opts?.strictMcpConfig) {
    args.push('--strict-mcp-config');
  }
  if (opts?.inlineSettings) {
    args.push('--settings', JSON.stringify(opts.inlineSettings));
  }
  if (opts?.inlineAgents) {
    args.push('--agents', JSON.stringify(opts.inlineAgents));
  }
  if (opts?.pluginDirs?.length) {
    for (const dir of opts.pluginDirs) {
      if (dir.trim()) args.push('--plugin-dir', dir.trim());
    }
  }
  if (opts?.disableSlashCommands) {
    args.push('--disable-slash-commands');
  }
  if (opts?.outputStyle) {
    args.push('--output-style', opts.outputStyle);
  }

  args.push(req.prompt);
  return { args };
}

export function createClaudeStreamParser(
  emit: (event: AgentStreamEvent) => void,
  sessionId: string,
): LineStreamParser {
  const toolNamesById = new Map<string, string>();
  let sawStreamText = false;
  let sawStreamThinking = false;

  const resetStreamFlags = () => {
    sawStreamText = false;
    sawStreamThinking = false;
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

        if (obj.type === 'system' && obj.subtype === 'init') {
          const mcpServers = Array.isArray(obj.mcp_servers)
            ? (obj.mcp_servers as Array<Record<string, unknown>>)
                .filter((s) => typeof s?.name === 'string')
                .map(
                  (s): ClaudeMcpServerStatus => ({
                    name: String(s.name),
                    status: typeof s.status === 'string' ? s.status : 'unknown',
                    ...(typeof s.error === 'string' ? { error: s.error } : {}),
                  }),
                )
            : undefined;

          emit({
            type: 'init',
            ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
            ...(Array.isArray(obj.tools) ? { tools: obj.tools.map(String) } : {}),
            ...(mcpServers ? { mcpServers } : {}),
            ...(Array.isArray(obj.slash_commands)
              ? { slashCommands: obj.slash_commands.map(String) }
              : {}),
            ...(Array.isArray(obj.skills) ? { skills: obj.skills.map(String) } : {}),
            ...(Array.isArray(obj.agents) ? { agents: obj.agents.map(String) } : {}),
            ...(typeof obj.permissionMode === 'string'
              ? { permissionMode: obj.permissionMode }
              : {}),
          });
          return;
        }

        if (obj.type === 'assistant' && typeof obj.message === 'object' && obj.message !== null) {
          const msg = obj.message as { model?: unknown; content?: Array<Record<string, unknown>> };
          const isSynthetic = msg.model === '<synthetic>';
          for (const block of msg.content ?? []) {
            if (block.type === 'text' && typeof block.text === 'string') {
              if (!sawStreamText || isSynthetic) {
                emit({ type: 'delta', text: block.text });
              }
            } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
              if (!sawStreamThinking || isSynthetic) {
                emit({ type: 'thinking', text: block.thinking });
              }
            } else if (block.type === 'tool_use' && typeof block.name === 'string') {
              const toolUseId = typeof block.id === 'string' ? block.id : undefined;
              if (toolUseId) toolNamesById.set(toolUseId, block.name);
              emit({
                type: 'tool_use',
                name: block.name,
                ...(toolUseId ? { toolUseId } : {}),
                ...(block.input !== undefined ? { input: block.input } : {}),
              });
            }
          }
          return;
        }

        if (obj.type === 'user' && typeof obj.message === 'object' && obj.message !== null) {
          resetStreamFlags();
          const msg = obj.message as { content?: Array<Record<string, unknown>> };
          for (const block of msg.content ?? []) {
            if (block.type === 'tool_result') {
              const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
              const name = (toolUseId && toolNamesById.get(toolUseId)) || 'tool';
              const output = summarizeOutput(block.content);
              emit({
                type: 'tool_result',
                name,
                ...(toolUseId ? { toolUseId } : {}),
                ok: block.is_error !== true,
                ...(output !== undefined ? { output } : {}),
              });
            }
          }
          return;
        }

        if (obj.type === 'stream_event' && typeof obj.event === 'object' && obj.event !== null) {
          const ev = obj.event as { type?: string; delta?: { type?: string; text?: string; thinking?: string } };
          if (ev.type === 'message_start') {
            resetStreamFlags();
            return;
          }
          if (ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
            sawStreamText = true;
            emit({ type: 'delta', text: ev.delta.text });
          } else if (ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
            sawStreamThinking = true;
            emit({ type: 'thinking', text: ev.delta.thinking });
          }
          return;
        }

        if (obj.type === 'result') {
          resetStreamFlags();
          const rawUsage =
            typeof obj.usage === 'object' && obj.usage !== null
              ? (obj.usage as Record<string, unknown>)
              : undefined;
          const usage: ClaudeUsageMetrics | undefined = rawUsage
            ? {
                ...(typeof rawUsage.input_tokens === 'number'
                  ? { inputTokens: rawUsage.input_tokens }
                  : {}),
                ...(typeof rawUsage.output_tokens === 'number'
                  ? { outputTokens: rawUsage.output_tokens }
                  : {}),
                ...(typeof rawUsage.cache_read_input_tokens === 'number'
                  ? { cacheReadInputTokens: rawUsage.cache_read_input_tokens }
                  : {}),
                ...(typeof rawUsage.cache_creation_input_tokens === 'number'
                  ? { cacheCreationInputTokens: rawUsage.cache_creation_input_tokens }
                  : {}),
              }
            : undefined;

          const permissionDenials: ClaudePermissionDenial[] | undefined = Array.isArray(
            obj.permission_denials,
          )
            ? (obj.permission_denials as Array<Record<string, unknown>>)
                .filter((d) => typeof d?.tool_name === 'string')
                .map((d) => ({
                  toolName: String(d.tool_name),
                  ...(typeof d.tool_use_id === 'string' ? { toolUseId: d.tool_use_id } : {}),
                  ...(d.tool_input !== undefined ? { toolInput: d.tool_input } : {}),
                }))
            : undefined;

          // Do not re-emit `obj.result` as delta to avoid duplicating streamed text.
          emit({
            type: 'result_meta',
            ...(typeof obj.total_cost_usd === 'number'
              ? { totalCostUsd: obj.total_cost_usd }
              : {}),
            ...(typeof obj.num_turns === 'number' ? { numTurns: obj.num_turns } : {}),
            ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
            ...(typeof obj.stop_reason === 'string' ? { stopReason: obj.stop_reason } : {}),
            ...(typeof obj.is_error === 'boolean' ? { isError: obj.is_error } : {}),
            ...(obj.structured_output !== undefined
              ? { structuredOutput: obj.structured_output }
              : {}),
            ...(permissionDenials?.length ? { permissionDenials } : {}),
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
