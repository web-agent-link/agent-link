import type { McpServerSpec, Scope, SkillBundle } from './index.js';

// ---------------------------------------------------------------------------
// Gemini CLI configuration surfaces (.gemini/settings.json, commands, GEMINI.md)
// ---------------------------------------------------------------------------

export type GeminiApprovalMode = 'default' | 'auto_edit' | 'plan' | 'yolo';
export type GeminiOutputFormat = 'text' | 'json' | 'stream-json';
export type GeminiSettingsScope = 'project' | 'global';

export type GeminiHookEvent =
  | 'SessionStart'
  | 'BeforeAgent'
  | 'AfterAgent'
  | 'BeforeTool'
  | 'AfterTool'
  | 'BeforeModel'
  | 'AfterModel'
  | (string & {});

export interface GeminiHookHandler {
  name?: string;
  type: 'command';
  command: string;
  timeout?: number;
}

export interface GeminiHookMatcher {
  matcher?: string;
  hooks: GeminiHookHandler[];
}

export type GeminiHooksConfig = Partial<Record<GeminiHookEvent, GeminiHookMatcher[]>>;

export interface GeminiSettingsSpec {
  model?: string;
  approvalMode?: GeminiApprovalMode;
  sandbox?: boolean;
  excludeTools?: string[];
  hooks?: GeminiHooksConfig;
  mcpServers?: McpServerSpec[];
  extra?: Record<string, unknown>;
}

export interface GeminiCommandSpec {
  name: string;
  description: string;
  prompt: string;
  scope?: Exclude<Scope, 'session'>;
}

export type GeminiMemoryTarget = 'GEMINI.md' | '~/.gemini/GEMINI.md';

export interface GeminiMemorySpec {
  content: string;
  /** Optional managed marker ID for non-destructive section updates. */
  sectionId?: string;
  target?: GeminiMemoryTarget;
}

export interface GeminiSubagentSpec {
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
  scope?: Exclude<Scope, 'session'>;
}

export interface GeminiExtensionManifest {
  name: string;
  version: string;
  description?: string;
  contextFileName?: string;
  excludeTools?: string[];
  mcpServers?: Record<string, unknown>;
}

/** Unified bundle for exporting/previewing a `.gemini/` configuration pack. */
export interface GeminiConfigPack {
  settings?: GeminiSettingsSpec;
  settingsScope?: GeminiSettingsScope;
  commands?: GeminiCommandSpec[];
  memory?: GeminiMemorySpec[];
  subagents?: GeminiSubagentSpec[];
  skills?: SkillBundle[];
  mcpServers?: McpServerSpec[];
  extensionManifest?: GeminiExtensionManifest;
}

// ---------------------------------------------------------------------------
// Gemini CLI run options
// ---------------------------------------------------------------------------

export interface GeminiRunOptions {
  /** Override approval mode (`--approval-mode`). */
  approvalMode?: GeminiApprovalMode;
  /** Output format (`--output-format`). */
  outputFormat?: GeminiOutputFormat;
  /** Run inside sandbox (`-s` / `--sandbox`). */
  sandbox?: boolean;
  /** Additional workspace directories (`--include-directories`, max 5). */
  includeDirectories?: string[];
  /** Auto-approve all actions (`--yolo` — gated behind host `allowUnsafeModes`). */
  yolo?: boolean;
}
