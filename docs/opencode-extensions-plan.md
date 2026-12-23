# OpenCode Extensions Plan

Plan for adding **OpenCode**–specific capabilities to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All OpenCode-specific code lives in dedicated files (`packages/protocol/src/opencode.ts`, `packages/core-engine/src/opencode/*`, `packages/client/src/opencode.ts`, and the OpenCode adapter in `packages/native-host`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic; OpenCode modules compose their exported primitives.
- **Additive protocol changes**: Only optional fields (`ChatRequest.opencode`) are added to shared types. Existing `AgentStreamEvent` variants are reused.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Current Support vs. Docs Gap Analysis

Currently, OpenCode has:
- Basic invocation in `packages/native-host/src/runtime/adapters.ts` (`opencode run`, optional `--model` and `--session`).
- Plain-text output parsing only (`streamingJson: false`).
- Basic MCP output in `packages/core-engine/src/mcp.ts` (`opencode.json` / `~/.config/opencode/opencode.json`, `{ mcp: { <name>: ... } }`).
- Skill path mapping (`.opencode/skills`, `~/.config/opencode/skills`).

| Surface | OpenCode Location / Format | Missing Capabilities |
| :--- | :--- | :--- |
| **Config (JSON / JSONC)** | `opencode.jsonc`, `.opencode/opencode.jsonc`, `~/.config/opencode/opencode.jsonc` | `$schema` support, `instructions`, `permissions`, `agents`, `commands`, `plugins`, and non-destructive merge across scopes (preserving comments caveat: emit clean JSON when writing or preserve unknown keys). |
| **MCP Nuances** | `mcp.servers.<name>` (modern) / `mcp.<name>` (legacy) | **`{env:VAR}`** placeholder syntax (no leading `$`), `oauth: boolean`, `disabled: boolean`, `timeout` (ms number or `{ startup, catalog }`), and `mcp.servers` schema format. |
| **Permissions** | `permissions` ordered rule array (`{ action, resource, effect: 'allow' \| 'deny' \| 'ask' }`) | Validation & risk scanning respecting **last matching rule wins** precedence. |
| **Agents** | `.opencode/agents/<name>.md`, `~/.config/opencode/agents/<name>.md`, or inline `agents` in config | Frontmatter parser/validator/compiler (system prompt, model, permissions, behavior profile). |
| **Commands** | `.opencode/commands/**/*.md`, `~/.config/opencode/commands/**/*.md`, or inline `commands` in config | Nested path support (`/team/review`), frontmatter (`agent`, `model`, `description`), and template placeholders (`$ARGUMENTS`). |
| **Instructions & Rules** | `AGENTS.md`, `~/.config/opencode/AGENTS.md`, `instructions` array | Non-destructive bounded-marker updates for `AGENTS.md` plus `instructions` list merging (files, globs, URLs). |
| **Plugins** | `plugins` array in config / `.opencode/plugins/` | Validation & risk checks for npm package / local path plugin entries. |
| **Run Options (`opencode run`)** | CLI flags | `--format json`, `--agent <name>`, `--continue` (`-c`), `--file` / `-f` (repeatable), `--share`, `--attach`, `--auto`, `--standalone`, `--model provider/model`. |
| **JSON Stream Events** | `opencode run --format json` | NDJSON event parsing (switching adapter from plain text to `streamingJson: true`). |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/`)
- **`opencode.ts`** (new):
  - `OpenCodeConfigScope`: `'project' | 'local' | 'global'` (`opencode.jsonc`, `.opencode/opencode.jsonc`, `~/.config/opencode/opencode.jsonc`)
  - `OpenCodePermissionEffect`: `'allow' | 'deny' | 'ask'`
  - `OpenCodePermissionRule`: `{ action: string; resource: string; effect: OpenCodePermissionEffect }`
  - `OpenCodeMcpTimeout`: `number | { startup?: number; catalog?: number }`
  - `OpenCodeMcpServerOptions`: `oauth?: boolean`, `disabled?: boolean`, `timeout?: OpenCodeMcpTimeout`
  - `OpenCodeAgentSpec`: `name`, `description?`, `prompt`, `model?`, `permissions?`, `scope?`
  - `OpenCodeCommandSpec`: `name` (supports nested e.g. `team/review`), `description?`, `template`, `agent?`, `model?`, `scope?`
  - `OpenCodePluginEntry`: `string | { package: string; options?: Record<string, unknown> }`
  - `OpenCodeInstructionsSpec`: `content`, `sectionId?`, `target?` (`'AGENTS.md' | '~/.config/opencode/AGENTS.md'`)
  - `OpenCodeConfigSpec`: `$schema?`, `model?`, `instructions?`, `permissions?`, `plugins?`, `agents?`, `commands?`, `mcpServers?`, `extra?`
  - `OpenCodeConfigPack`: unified export bundle (`config`, `configScope`, `instructions`, `agents`, `commands`, `skills`, `mcpServers`)
  - `OpenCodeRunOptions`: `format` (`'json' | 'default'`), `agent`, `continueLast`, `files`, `share`, `attach`, `auto` (flagged high-risk), `standalone`
- **`index.ts`** (minimal additive wiring):
  - Add optional `opencode?: OpenCodeRunOptions` on `ChatRequest`.
  - Add `export * from './opencode.js'`.

### 2. Core Engine (`packages/core-engine/src/opencode/`)
Pure TypeScript, zero Node built-ins:
- **`mcp.ts`** (Phase 1):
  - `isOpenCodeEnvPlaceholder` — recognizes OpenCode's native `{env:VAR}` syntax (without `$`) in addition to `${env:VAR}`.
  - `validateOpenCodeMcpSpec` — wraps common `validateMcpSpec`, re-evaluates `{env:VAR}` headers/env values, validates `timeout` (`number > 0` or `{ startup, catalog }`), and notes default `oauth: true` on remote servers.
  - `compileOpenCodeMcpEntry` — emits `{ type: 'local' | 'remote', ... }` with `oauth`, `disabled`, `timeout`, `environment` (local), or `headers` (remote), supporting modern `mcp.servers.<name>`.
- **`sanitize.ts`** (Phase 1):
  - `scanOpenCodePermissions` — evaluates ordered `permissions` rules with **last matching rule wins** semantics; flags trailing wildcard `allow` rules and notes shadowed `deny` rules.
  - `scanOpenCodePlugins` — flags unpinned remote/local plugin paths for review.
  - `scanOpenCodeRunOptions` — warns/flags `--auto` (auto-approve) and `--share` (publishes session link).
- **`config.ts`** (Phase 2):
  - `getOpenCodeConfigPath(scope)` (`opencode.jsonc`, `.opencode/opencode.jsonc`, `~/.config/opencode/opencode.jsonc`).
  - `stripJsoncComments` — minimal helper to parse JSONC configs cleanly when reading/merging.
  - `validateOpenCodeConfig`, `compileOpenCodeConfig`, and non-destructive `mergeOpenCodeConfig` (preserving unknown keys and deduping `instructions`).
- **`agents.ts`** (Phase 2):
  - `getOpenCodeAgentPath(name, scope)` (`.opencode/agents/<name>.md`, `~/.config/opencode/agents/<name>.md`).
  - `validateOpenCodeAgent`, `compileOpenCodeAgentMarkdown`, `parseOpenCodeAgentMarkdown`.
- **`commands.ts`** (Phase 2):
  - `getOpenCodeCommandPath(name, scope)` (supports nested paths like `.opencode/commands/team/review.md`).
  - `validateOpenCodeCommand`, `compileOpenCodeCommandMarkdown`, `parseOpenCodeCommandMarkdown` (rejects unsafe path segments via `normalizeSafeRelativePath`).
  - `mergeOpenCodeInstructions` & `removeOpenCodeInstructionsSection` (bounded `<!-- agentlink:start:<sectionId> -->` markers for `AGENTS.md`).
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/opencode.ts` — Phase 3)
- `previewOpenCodeConfig`, `previewOpenCodeAgent`, `previewOpenCodeCommand`, `previewOpenCodeMcp`.
- `buildOpenCodeExportPlan` for zero-install `opencode.jsonc` / `.opencode/` (`agents/`, `commands/`, `skills/`) + `AGENTS.md` ZIP/FS exports.

### 4. Native Host (`packages/native-host/src/runtime/adapters.ts` — Phase 4)
- Switch OpenCode adapter to `streamingJson: true` using `opencode run --format json`.
- Wire `OpenCodeRunOptions` CLI flags (`--agent`, `--continue`, `-f`, `--share`, `--attach`, `--auto`, `--standalone`).
- Map OpenCode NDJSON events into `AgentStreamEvent`.

---

## Execution Order

1. **Protocol**: `packages/protocol/src/opencode.ts` + additive `ChatRequest.opencode` + `test/protocol.test.ts`.
2. **Core Engine Phase 1**: `src/opencode/{mcp,sanitize,index}.ts` + `test/opencode-phase1.test.ts`.
3. **Core Engine Phase 2**: `src/opencode/{config,agents,commands}.ts` + `test/opencode-phase2.test.ts`.
4. **Client Phase 3**: `packages/client/src/opencode.ts` + tests.
5. **Native Host Phase 4**: `--format json` parser + flag wiring + fixture tests.
