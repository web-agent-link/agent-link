# Cursor CLI (`cursor-agent`) Extensions Plan

Plan for adding **Cursor CLI (`cursor-agent`)** support to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Cursor-specific code lives in dedicated files (`packages/protocol/src/cursor.ts`, `packages/core-engine/src/cursor/*`, `packages/client/src/cursor.ts`, `packages/native-host/src/runtime/cursor.ts`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic.
- **Additive protocol changes**: Add optional `cursor?: CursorRunOptions` on `ChatRequest` and reuse existing `AgentStreamEvent` variants.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Feature Inventory (from Docs)

| Surface | Cursor Location / Format | Capabilities to Support |
| :--- | :--- | :--- |
| **Headless CLI** | `cursor-agent -p "<prompt>" --output-format stream-json --stream-partial-output` | Non-interactive print mode, `text` / `json` / `stream-json`, `--stream-partial-output`, `--resume` / `--continue`, `--approve-mcps`. |
| **MCP Config** | `.cursor/mcp.json`, `~/.cursor/mcp.json` | Standard `mcpServers` JSON format mirroring the Cursor IDE, non-destructive merge. |
| **Project Rules** | `.cursor/rules/*.mdc` | Markdown-with-frontmatter (`description`, `globs`, `alwaysApply`) parser, validator, and compiler. |
| **Instructions** | `AGENTS.md` | Non-destructive bounded-marker updates (shared pattern). |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/cursor.ts`)
- `CursorOutputFormat`: `'text' | 'json' | 'stream-json'`
- `CursorMcpScope`: `'project' | 'global'` (`.cursor/mcp.json`, `~/.cursor/mcp.json`)
- `CursorRuleSpec`: `{ id: string; description?: string; globs?: string[]; alwaysApply?: boolean; content: string }`
- `CursorInstructionsSpec`: `{ content: string; sectionId?: string; target?: 'AGENTS.md' }`
- `CursorConfigPack`: `{ rules?, instructions?, mcpServers?, mcpScope? }`
- `CursorRunOptions`: `{ outputFormat?: CursorOutputFormat; streamPartialOutput?: boolean; continueLast?: boolean; approveMcps?: boolean }`
- Add optional `cursor?: CursorRunOptions` on `ChatRequest` and `export * from './cursor.js'` in `packages/protocol/src/index.ts`.

### 2. Core Engine (`packages/core-engine/src/cursor/`)
- **`mcp.ts`** (Phase 1): `getCursorMcpConfigPath(scope)`, `validateCursorMcpSpec`, `compileCursorMcpJson`, `mergeCursorMcpJson`.
- **`sanitize.ts`** (Phase 1): `scanCursorRunOptions` (flags `approveMcps: true` as warning), `scanCursorRuleContent` (reuses `scanTextForSecrets`).
- **`rules.ts`** (Phase 2): `getCursorRulePath(id)` (`.cursor/rules/<id>.mdc`), `validateCursorRule`, `compileCursorRuleMdc`, `parseCursorRuleMdc` round-trip, `mergeCursorInstructions`, `removeCursorInstructionsSection`.
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/cursor.ts` — Phase 3)
- `previewCursorRule`, `previewCursorMcp`.
- `buildCursorExportPlan`, `downloadCursorPackZip`, `buildCursorCopyPrompt`, `saveCursorPackToDirectory` (exports `.cursor/rules/*.mdc`, `.cursor/mcp.json`, and `AGENTS.md`).

### 4. Native Host (`packages/native-host/src/runtime/cursor.ts` — Phase 4)
- Register `'cursor'` builtin adapter (`command: 'cursor-agent'`, `capabilities: { acp: false, skills: false, mcp: true, resume: true, streamingJson: true }`).
- `buildCursorArgs` (`-p`, `--output-format`, `--stream-partial-output`, `--model`, `--resume` / `--continue`, `--approve-mcps` gated safely).
- `createCursorStreamParser` (NDJSON `stream-json` parsing + plain-text fallback).

---

## Execution Order
1. **Protocol**: `packages/protocol/src/cursor.ts` + additive `ChatRequest.cursor` + tests.
2. **Core Engine Phase 1**: `src/cursor/{mcp,sanitize,index}.ts` + tests.
3. **Core Engine Phase 2**: `src/cursor/rules.ts` + tests.
4. **Client Phase 3**: `packages/client/src/cursor.ts` + tests.
5. **Native Host Phase 4**: `src/runtime/cursor.ts` + adapter registration + tests.
