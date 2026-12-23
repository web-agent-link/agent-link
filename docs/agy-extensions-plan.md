# Google Antigravity CLI (`agy`) Extensions Plan

Plan for adding **Google Antigravity CLI (`agy`)** support to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All `agy`-specific code lives in dedicated files (`packages/protocol/src/agy.ts`, `packages/core-engine/src/agy/*`, `packages/client/src/agy.ts`, `packages/native-host/src/runtime/agy.ts`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic.
- **Additive protocol changes**: Add optional `agy?: AgyRunOptions` on `ChatRequest` and reuse existing `AgentStreamEvent` variants.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Feature Inventory (from Docs)

| Surface | Antigravity Location / Format | Capabilities to Support |
| :--- | :--- | :--- |
| **Headless CLI** | `agy -p "<prompt>" --output-format json\|text` | Non-interactive print mode (`-p` / `--print` / `--prompt`), `--output-format` (`text`, `json`), clean stdout/stderr separation. |
| **MCP Config** | `.agents/mcp_config.json`, `~/.gemini/config/mcp_config.json` | Tolerant JSONC/BOM parsing on read, `mcpServers` merge, `agy mcp add` compatibility. |
| **Rules** | `AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md`, `.agents/GEMINI.md`, `.agents/rules/*.md`, `~/.gemini/AGENTS.md`, `~/.gemini/config/AGENTS.md`, `~/.gemini/rules/*.md` | Non-destructive bounded-marker updates for instruction files and modular `.agents/rules/*.md` compilation. |
| **Skills** | `.agents/skills/<id>/SKILL.md`, `~/.gemini/config/skills/<id>/SKILL.md` | Skill bundle path mapping and validation wrapping common `skill.ts` / `sanitize.ts`. |
| **Plugins** | `agy plugin install <source>` / `agy plugin list` | Plugin manifest reference/validation and export helpers for skill + MCP bundles. |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/agy.ts`)
- `AgyOutputFormat`: `'text' | 'json'`
- `AgyScope`: `'project' | 'global'`
- `AgyMcpScope`: `'project' | 'global'` (`.agents/mcp_config.json`, `~/.gemini/config/mcp_config.json`)
- `AgyRuleSpec`: `{ id: string; content: string; scope?: AgyScope }`
- `AgyMemoryTarget`: `'AGENTS.md' | 'GEMINI.md' | '.agents/AGENTS.md' | '.agents/GEMINI.md' | '~/.gemini/config/AGENTS.md'`
- `AgyMemorySpec`: `{ content: string; sectionId?: string; target?: AgyMemoryTarget }`
- `AgyConfigPack`: `{ rules?, memory?, skills?, mcpServers?, mcpScope? }`
- `AgyRunOptions`: `{ outputFormat?: AgyOutputFormat }`
- Add optional `agy?: AgyRunOptions` on `ChatRequest` and `export * from './agy.js'` in `packages/protocol/src/index.ts`.

### 2. Core Engine (`packages/core-engine/src/agy/`)
- **`mcp.ts`** (Phase 1): `getAgyMcpConfigPath(scope)`, `stripAgyJsoncComments` (handles comments, trailing commas, UTF-8 BOM), `validateAgyMcpSpec`, `compileAgyMcpJson`, `mergeAgyMcpJson`.
- **`sanitize.ts`** (Phase 1): `scanAgyRuleContent` (reuses `scanTextForSecrets`).
- **`rules.ts`** (Phase 2): `getAgyRulePath(id, scope)` (`.agents/rules/<id>.md` / `~/.gemini/rules/<id>.md`), `validateAgyRule`, `compileAgyRuleMarkdown`, `mergeAgyMemory`, `removeAgyMemorySection`.
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/agy.ts` — Phase 3)
- `previewAgyMcp`, `previewAgyRule`.
- `buildAgyExportPlan`, `downloadAgyPackZip`, `buildAgyCopyPrompt`, `saveAgyPackToDirectory` (exports `.agents/rules/*.md`, `.agents/skills/*/SKILL.md`, `.agents/mcp_config.json`, and `AGENTS.md`/`GEMINI.md`).

### 4. Native Host (`packages/native-host/src/runtime/agy.ts` — Phase 4)
- Register `'agy'` builtin adapter (`command: 'agy'`, `capabilities: { acp: false, skills: true, mcp: true, resume: false, streamingJson: false }`).
- `buildAgyArgs` (`['-p', req.prompt, '--output-format', outputFormat]`).
- `createAgyStreamParser` (handles `--output-format json` payload extraction to `delta` + plain-text fallback).

---

## Execution Order
1. **Protocol**: `packages/protocol/src/agy.ts` + additive `ChatRequest.agy` + tests.
2. **Core Engine Phase 1**: `src/agy/{mcp,sanitize,index}.ts` + tests.
3. **Core Engine Phase 2**: `src/agy/rules.ts` + tests.
4. **Client Phase 3**: `packages/client/src/agy.ts` + tests.
5. **Native Host Phase 4**: `src/runtime/agy.ts` + adapter registration + tests.
