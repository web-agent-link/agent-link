# Gemini CLI Extensions Plan

Plan for adding **Gemini CLI**–specific capabilities to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Gemini-specific code lives in dedicated files (`packages/protocol/src/gemini.ts`, `packages/core-engine/src/gemini/*`, `packages/client/src/gemini.ts`, and the Gemini adapter in `packages/native-host`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic; Gemini modules compose their exported primitives.
- **Additive protocol changes**: Only optional fields (`ChatRequest.gemini`) are added to shared types. Existing `AgentStreamEvent` variants (`init`, `tool_use`, `tool_result`, `result_meta`) are reused.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Current Support vs. Docs Gap Analysis

Currently, Gemini CLI has:
- Basic invocation in `packages/native-host/src/runtime/adapters.ts` (`gemini -p <prompt>`, optional `-s` and `-m`).
- Plain-text output parsing only (`streamingJson: false`, `resume: false`).
- Basic MCP metadata in `packages/core-engine/src/mcp.ts` (`.gemini/settings.json` / `~/.gemini/settings.json`, root key `mcpServers`).
- Skill path mapping (`.gemini/skills`, `~/.gemini/skills`).

| Surface | Gemini Location / Format | Missing Capabilities |
| :--- | :--- | :--- |
| **Settings** | `.gemini/settings.json`, `~/.gemini/settings.json` | Default approval mode, `excludeTools`, `hooks`, security policies, UI/runtime settings, and non-destructive deep merging. |
| **Hooks** | `hooks` block in `settings.json` (`SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterModel`, etc.) | Schema validation (matcher + `type: "command"` handlers) and shell-pattern / secret scanning. |
| **Custom Commands** | `.gemini/commands/*.toml`, `~/.gemini/commands/*.toml` | TOML validator, compiler, and parser (`description`, `prompt` with `{{args}}` placeholder). |
| **Context Memory** | `GEMINI.md`, `~/.gemini/GEMINI.md` | Non-destructive bounded-marker updates (matching `CLAUDE.md` / `AGENTS.md` pattern). |
| **Subagents** | `.gemini/agents/*.md`, `~/.gemini/agents/*.md` (and `.agents/`) | Frontmatter parser, validator, and compiler for isolated subagents (custom prompt, tools, inline MCP). |
| **Extensions** | `~/.gemini/extensions/<name>/gemini-extension.json` | Extension manifest validator & export planner bundling commands, `GEMINI.md`, MCP servers, `excludeTools`, and subagents. |
| **Run Options** | CLI flags | `--output-format` (`text` / `json` / `stream-json`), `--approval-mode` (`default` / `auto_edit` / `plan` / `yolo`), `--sandbox` (`-s`), `--include-directories` (up to 5 dirs). |
| **Stream Events** | `--output-format stream-json` | `init` (`session_id`, `model`), `message` (`delta: true`), `tool_use` (`tool_id`, `tool_name`, `parameters`), `tool_result` (`tool_id`, `status`, `output`), `error`, `result` (`stats`: `input_tokens`, `output_tokens`, `total_cost_usd`). |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/`)
- **`gemini.ts`** (new):
  - `GeminiApprovalMode`: `'default' | 'auto_edit' | 'plan' | 'yolo'`
  - `GeminiOutputFormat`: `'text' | 'json' | 'stream-json'`
  - `GeminiHookEvent`: `'SessionStart' | 'BeforeAgent' | 'AfterAgent' | 'BeforeTool' | 'AfterTool' | 'BeforeModel' | 'AfterModel' | (string & {})`
  - `GeminiHookHandler`: `{ name?: string; type: 'command'; command: string; timeout?: number }`
  - `GeminiHookMatcher`: `{ matcher?: string; hooks: GeminiHookHandler[] }`
  - `GeminiHooksConfig`: `Partial<Record<GeminiHookEvent, GeminiHookMatcher[]>>`
  - `GeminiSettingsSpec`: `model?`, `approvalMode?`, `sandbox?`, `excludeTools?`, `hooks?`, `mcpServers?`, `extra?`
  - `GeminiCommandSpec`: `name`, `description`, `prompt`, `scope?` (`'project' | 'global'`)
  - `GeminiMemorySpec`: `content`, `sectionId?`, `target?` (`'GEMINI.md' | '~/.gemini/GEMINI.md'`)
  - `GeminiSubagentSpec`: `name`, `description`, `prompt`, `tools?`, `model?`, `scope?`
  - `GeminiExtensionManifest`: `name`, `version`, `description?`, `contextFileName?`, `excludeTools?`, `mcpServers?`
  - `GeminiConfigPack`: unified export bundle (`settings`, `commands`, `memory`, `subagents`, `skills`, `mcpServers`, `extensionManifest`)
  - `GeminiRunOptions`: `approvalMode`, `outputFormat`, `sandbox`, `includeDirectories` (max 5), `yolo` (flagged high-risk)
- **`index.ts`** (minimal additive wiring):
  - Add optional `gemini?: GeminiRunOptions` on `ChatRequest`.
  - Add `export * from './gemini.js'`.

### 2. Core Engine (`packages/core-engine/src/gemini/`)
Pure TypeScript, zero Node built-ins:
- **`mcp.ts`** (Phase 1):
  - `validateGeminiMcpSpec` — wraps common `validateMcpSpec`, verifies explicit `env` declarations for sensitive variables (required for Gemini consent).
  - `mergeGeminiMcpIntoSettings` — non-destructively merges `mcpServers` into `.gemini/settings.json` while preserving `hooks`, `excludeTools`, and other settings.
- **`sanitize.ts`** (Phase 1):
  - `scanGeminiApprovalMode` — flags `yolo` approval mode as high-risk and notes `auto_edit` write scope.
  - `scanGeminiHooks` — checks hook shell commands for dangerous patterns and hardcoded secrets (reusing `scanTextForSecrets`).
- **`settings.ts`** (Phase 2):
  - `getGeminiSettingsPath(scope)` (`.gemini/settings.json`, `~/.gemini/settings.json`).
  - `validateGeminiSettings`, `compileGeminiSettings`, and non-destructive `mergeGeminiSettings`.
- **`commands.ts`** (Phase 2):
  - `getGeminiCommandPath(name, scope)` (`.gemini/commands/<name>.toml`, `~/.gemini/commands/<name>.toml`).
  - `validateGeminiCommand`, `compileGeminiCommandToml`, and `parseGeminiCommandToml` (handles `description` and multiline `"""` `prompt` with `{{args}}`).
- **`memory.ts`** (Phase 2):
  - `mergeGeminiMemory` & `removeGeminiMemorySection` (bounded `<!-- agentlink:start:<sectionId> -->` markers for `GEMINI.md`).
- **`agents.ts`** (Phase 2):
  - `getGeminiSubagentPath`, `validateGeminiSubagent`, `compileGeminiSubagentMarkdown`, `parseGeminiSubagentMarkdown`.
  - `validateGeminiExtensionManifest` & `compileGeminiExtensionManifest` (`gemini-extension.json`).
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/gemini.ts` — Phase 3)
- `previewGeminiSettings`, `previewGeminiCommand`, `previewGeminiHooks`, `previewGeminiExtension`.
- `buildGeminiExportPlan` for zero-install `.gemini/` (`settings.json`, `commands/*.toml`, `agents/*.md`, `skills/`) + `GEMINI.md` ZIP/FS exports.

### 4. Native Host (`packages/native-host/src/runtime/adapters.ts` — Phase 4)
- Switch Gemini adapter to `streamingJson: true` using `--output-format stream-json`.
- Wire `GeminiRunOptions` CLI flags (`--approval-mode`, `--sandbox`, `--include-directories` capped at 5).
- Parse `init`, `message` (`delta`), `tool_use`, `tool_result`, `error`, and `result` (`stats` → `result_meta`).

---

## Execution Order

1. **Protocol**: `packages/protocol/src/gemini.ts` + additive `ChatRequest.gemini` + `test/protocol.test.ts`.
2. **Core Engine Phase 1**: `src/gemini/{mcp,sanitize,index}.ts` + `test/gemini-phase1.test.ts`.
3. **Core Engine Phase 2**: `src/gemini/{settings,commands,memory,agents}.ts` + `test/gemini-phase2.test.ts`.
4. **Client Phase 3**: `packages/client/src/gemini.ts` + tests.
5. **Native Host Phase 4**: `stream-json` parser + flag wiring + fixture tests.
