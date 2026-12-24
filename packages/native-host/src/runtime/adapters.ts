import type {
  AgentInfo,
  AgentStreamEvent,
  ChatRequest,
  PermissionMode,
} from '@web-agent-link/protocol';
import {
  BinaryCache,
  defaultBinaryCache,
  type ResolvedExecutable,
} from './resolve-bin.js';
import { buildClaudeArgs, createClaudeStreamParser } from './claude.js';
import { buildCodexArgs, createCodexStreamParser } from './codex.js';
import { buildCopilotArgs, createCopilotStreamParser } from './copilot.js';
import { buildGeminiArgs, createGeminiStreamParser } from './gemini.js';
import { buildAgyArgs, createAgyStreamParser } from './agy.js';
import { buildCursorArgs, createCursorStreamParser } from './cursor.js';
import { buildKiroArgs, createKiroStreamParser } from './kiro.js';
import { buildGrokArgs, createGrokStreamParser } from './grok.js';
import { buildOpenCodeArgs, createOpenCodeStreamParser } from './opencode.js';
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

function makeCliAdapter(spec: {
  id: string;
  label: string;
  command: string;
  capabilities: AgentAdapter['capabilities'];
  binaryCache?: BinaryCache;
  isMutating?: (req: Partial<ChatRequest>, allowUnsafeModes: boolean) => boolean;
  buildArgs: (req: NormalizedRunRequest) => { args: string[]; stdinText?: string };
  parser: (emit: (event: AgentStreamEvent) => void, sessionId: string) => LineStreamParser;
}): AgentAdapter {
  const cache = spec.binaryCache ?? defaultBinaryCache;
  const defaultIsMutating = (req: Partial<ChatRequest>) => req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
  return {
    id: spec.id,
    label: spec.label,
    command: spec.command,
    capabilities: spec.capabilities,
    isMutating: spec.isMutating ?? defaultIsMutating,
    async detect(options?: { refresh?: boolean }): Promise<AgentInfo | null> {
      const resolved = await cache.resolve(spec.command, options);
      if (!resolved) return null;
      return {
        id: spec.id,
        label: spec.label,
        executable: resolved.originalPath,
        version: await cache.probeVersion(resolved, options),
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

export function createBuiltinAdapters(options?: { binaryCache?: BinaryCache }): AgentAdapter[] {
  const binaryCache = options?.binaryCache;
  const claude = makeCliAdapter({
    id: 'claude',
    label: 'Claude Code',
    command: 'claude',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      const ov = req.claude?.permissionModeOverride;
      if (ov === 'plan') return false;
      if (ov === 'acceptEdits' || ov === 'default' || ov === 'dontAsk') return true;
      if (ov === 'bypassPermissions' && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildClaudeArgs,
    parser: createClaudeStreamParser,
  });

  const codex = makeCliAdapter({
    id: 'codex',
    label: 'OpenAI Codex',
    command: 'codex',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      const sb = req.codex?.sandboxMode;
      if (sb === 'read-only') return false;
      if (sb === 'workspace-write') return true;
      if (sb === 'danger-full-access' && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildCodexArgs,
    parser: createCodexStreamParser,
  });

  const copilot = makeCliAdapter({
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    command: 'copilot',
    capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      if (req.copilot?.allowAll && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildCopilotArgs,
    parser: createCopilotStreamParser,
  });

  const gemini = makeCliAdapter({
    id: 'gemini',
    label: 'Gemini CLI',
    command: 'gemini',
    capabilities: { acp: true, skills: true, mcp: true, resume: false, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      const mode = req.gemini?.approvalMode;
      if (mode === 'plan') return false;
      if (mode === 'auto_edit' || mode === 'default') return true;
      if ((mode === 'yolo' || req.gemini?.yolo) && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildGeminiArgs,
    parser: createGeminiStreamParser,
  });

  const opencode = makeCliAdapter({
    id: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    capabilities: { acp: false, skills: true, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      if (req.opencode?.auto && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildOpenCodeArgs,
    parser: createOpenCodeStreamParser,
  });

  const agy = makeCliAdapter({
    id: 'agy',
    label: 'Google Antigravity CLI',
    command: 'agy',
    capabilities: { acp: false, skills: true, mcp: true, resume: false, streamingJson: false },
    binaryCache,
    buildArgs: buildAgyArgs,
    parser: (emit) => createAgyStreamParser(emit),
  });

  const cursor = makeCliAdapter({
    id: 'cursor',
    label: 'Cursor CLI',
    command: 'cursor-agent',
    capabilities: { acp: false, skills: false, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      if (req.cursor?.approveMcps && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildCursorArgs,
    parser: createCursorStreamParser,
  });

  const kiro = makeCliAdapter({
    id: 'kiro',
    label: 'Kiro CLI',
    command: 'kiro-cli',
    capabilities: { acp: true, skills: false, mcp: true, resume: false, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      if (req.kiro?.trustAllTools && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildKiroArgs,
    parser: (emit) => createKiroStreamParser(emit),
  });

  const grok = makeCliAdapter({
    id: 'grok',
    label: 'Grok Build',
    command: 'grok',
    capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true },
    binaryCache,
    isMutating(req, allowUnsafeModes) {
      if ((req.grok?.yolo || req.grok?.trust) && allowUnsafeModes) return true;
      return req.permissionMode === 'workspace-write' || req.permissionMode === 'default';
    },
    buildArgs: buildGrokArgs,
    parser: createGrokStreamParser,
  });

  return [claude, codex, copilot, gemini, opencode, agy, cursor, kiro, grok];
}

export function createCustomAdapters(
  defs: Array<{ id: string; label: string; command: string; argsTemplate: string[] }>,
  options?: { binaryCache?: BinaryCache },
): AgentAdapter[] {
  return defs.map((def) =>
    makeCliAdapter({
      id: def.id,
      label: def.label,
      command: def.command,
      capabilities: { acp: false, skills: false, mcp: false, resume: false, streamingJson: false },
      binaryCache: options?.binaryCache,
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
