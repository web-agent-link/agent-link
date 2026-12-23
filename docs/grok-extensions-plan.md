# Grok Build (`grok`) Extensions Plan

Plan for adding **Grok Build (`grok`)** support to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Grok Build–specific code lives in dedicated files (`packages/protocol/src/grok.ts`, `packages/core-engine/src/grok/*`, `packages/client/src/grok.ts`, `packages/native-host/src/runtime/grok.ts`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic.
- **Additive protocol changes**: Add optional `grok?: GrokRunOptions` on `ChatRequest` and reuse existing `AgentStreamEvent` variants.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Feature Inventory (from Docs)

| Surface | Grok Build Location / Format | Capabilities to Support |
| :--- | :--- | :--- |
| **Headless CLI** | `grok -p "<prompt>" --output-format streaming-json` | `-p` / `--prompt`, `--output-format streaming-json`, `-c` / `-r <session>`, `-w <worktree>`, `--sandbox <profile>`, `--deny <pattern>`, `--max-turns <n>`, `--yolo` / `--always-approve` (gated), `--trust`. |
| **ACP** | `grok agent stdio` | Flag `acp: true` on adapter capabilities. |
| **Config (TOML)** | `~/.grok/config.toml` (+ `GROK_CONFIG` / `GROK_CONFIG_PATH` overlays) | Non-destructive TOML merge for model/sandbox/MCP sections (`[mcp_servers.<name>]` with `startup_timeout_sec`). |
| **Hooks** | `.grok/hooks/*.json`, `~/.grok/hooks/*.json` | JSON hook files (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`) with matcher + `command`/`http` handlers and risk scanning. |
| **Instructions & Skills** | `AGENTS.md`, `CLAUDE.md`, `grok skills` / `grok plugin` | Bounded-marker updates for `AGENTS.md` and skill bundle reuse. |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/grok.ts`)
- `GrokScope`: `'project' | 'global'`
- `GrokOutputFormat`: `'streaming-json' | 'text'`
- `GrokHookEvent`: `'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop' | (string & {})`
- `GrokHookHandler`: `{ type: 'command'; command: string; timeout?: number } | { type: 'http'; url: string; timeout?: number }`
- `GrokHookMatcher`: `{ matcher?: string; hooks: GrokHookHandler[] }`
- `GrokHookFileSpec`: `{ id: string; hooks: Partial<Record<GrokHookEvent, GrokHookMatcher[]>>; scope?: GrokScope }`
- `GrokMcpServerSpec`: extends `McpServerSpec` with optional `startupTimeoutSec?: number`
- `GrokConfigSpec`: `{ model?: string; sandbox?: string; mcpServers?: GrokMcpServerSpec[]; extraToml?: string }`
- `GrokInstructionsSpec`: `{ content: string; sectionId?: string; target?: 'AGENTS.md' | 'CLAUDE.md' }`
- `GrokConfigPack`: `{ config?, hooks?, instructions?, skills?, mcpServers? }`
- `GrokRunOptions`: `{ outputFormat?: GrokOutputFormat; continueLast?: boolean; worktree?: string; sandbox?: string; deny?: string[]; maxTurns?: number; yolo?: boolean; trust?: boolean }`
- Add optional `grok?: GrokRunOptions` on `ChatRequest` and `export * from './grok.js'` in `packages/protocol/src/index.ts`.

### 2. Core Engine (`packages/core-engine/src/grok/`)
- **`mcp.ts`** (Phase 1): `validateGrokMcpSpec`, `compileGrokMcpToml` (`[mcp_servers.<name>]` + `startup_timeout_sec`).
- **`sanitize.ts`** (Phase 1): `scanGrokHooks` (high-risk shell patterns, non-HTTPS URLs, secrets), `scanGrokRunOptions` (flags `yolo` / `trust`).
- **`config.ts`** (Phase 2): `getGrokConfigPath()`, `validateGrokConfig`, `compileGrokConfigToml`, `mergeGrokConfigToml`.
- **`hooks.ts`** (Phase 2): `getGrokHookPath(id, scope)` (`.grok/hooks/<id>.json` / `~/.grok/hooks/<id>.json`), `validateGrokHookFile`, `compileGrokHookFileJson`, `mergeGrokInstructions`, `removeGrokInstructionsSection`.
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/grok.ts` — Phase 3)
- `previewGrokConfig`, `previewGrokHookFile`, `previewGrokMcp`.
- `buildGrokExportPlan`, `downloadGrokPackZip`, `buildGrokCopyPrompt`, `saveGrokPackToDirectory` (exports `.grok/config.toml`, `.grok/hooks/*.json`, `AGENTS.md` / `CLAUDE.md`).

### 4. Native Host (`packages/native-host/src/runtime/grok.ts` — Phase 4)
- Register `'grok'` builtin adapter (`command: 'grok'`, `capabilities: { acp: true, skills: true, mcp: true, resume: true, streamingJson: true }`).
- `buildGrokArgs` (`-p`, `--output-format`, `-c` / `-r`, `-w`, `--sandbox`, repeatable `--deny`, `--max-turns`, `--trust`, and `--yolo` gated behind `allowUnsafeModes`).
- `createGrokStreamParser` (`streaming-json` NDJSON parsing + plain-text fallback).

---

## Execution Order
1. **Protocol**: `packages/protocol/src/grok.ts` + additive `ChatRequest.grok` + tests.
2. **Core Engine Phase 1**: `src/grok/{mcp,sanitize,index}.ts` + tests.
3. **Core Engine Phase 2**: `src/grok/{config,hooks}.ts` + tests.
4. **Client Phase 3**: `packages/client/src/grok.ts` + tests.
5. **Native Host Phase 4**: `src/runtime/grok.ts` + adapter registration + tests.
