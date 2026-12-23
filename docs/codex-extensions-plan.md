# Codex Extensions Plan

Plan for adding **OpenAI Codex CLI**–specific capabilities to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Codex-specific code lives in dedicated files (`packages/protocol/src/codex.ts`, `packages/core-engine/src/codex/*`, `packages/client/src/codex.ts`, and the Codex adapter in `packages/native-host`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic; Codex modules compose their exported primitives.
- **Additive protocol changes**: Only optional fields (`ChatRequest.codex`) are added to shared types. Existing `AgentStreamEvent` variants (`thinking`, `tool_use`, `tool_result`, `result_meta`) are reused.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Current Support vs. Docs Gap Analysis

Currently, Codex has:
- Basic `codex exec` / `codex exec resume` in `packages/native-host/src/runtime/adapters.ts` (`-s`, `-C`, `-m`, `--json`, `--skip-git-repo-check`).
- Partial JSONL parsing (`thread_id`, `agent_message`, `command_execution`).
- Basic TOML MCP output in `packages/core-engine/src/mcp.ts` (`command`/`args`/`env` or `url`/`http_headers`).
- Skill path mapping (`.codex/skills`, `~/.codex/skills`).

| Surface | Codex Location / Format | Missing Capabilities |
| :--- | :--- | :--- |
| **TOML Config** | `.codex/config.toml`, `~/.codex/config.toml` | `model`, `sandbox_mode` (`read-only`, `workspace-write`, `danger-full-access`), `approval_policy` (`on-request`, `granular`, `never`), named `[permissions.<name>]` / `default_permissions` (mutually exclusive with `sandbox_mode`). |
| **Profiles** | `$CODEX_HOME/<name>.config.toml` (`--profile <name>`) | Standalone profile files. Note: legacy inline `[profiles.name]` tables are deprecated in newer Codex releases and can error on startup. |
| **MCP Servers (TOML)** | `[mcp_servers.<name>]` | `bearer_token_env_var`, `env_http_headers`, `startup_timeout_sec`, `tool_timeout_sec`, `enabled_tools`, `disabled_tools` (deny overrides allow), and `default_tools_approval_mode`. |
| **Instructions** | `AGENTS.md`, `AGENTS.override.md` | Non-destructive bounded-marker updates (matching the `CLAUDE.md` pattern). |
| **Exec Policy / Rules** | `.codex/rules/*.rules` | Validation, compilation, and risk scanning for hard shell/execution policy rules beyond prompt-level `AGENTS.md`. |
| **Run Options (`codex exec`)** | CLI flags | `--output-schema <path>`, `-o` / `--output-last-message <path>`, `-i` / `--image <path>`, `--add-dir <path>`, `--profile <name>`, `--last` (for `exec resume`), sandbox/approval overrides. |
| **JSONL Stream Events** | `codex exec --json` | `turn.started`, `turn.completed` (`input_tokens`, `cached_input_tokens`, `output_tokens`, `reasoning_output_tokens`), `turn.failed` / `error`, `item.*` for `reasoning`, `file_change`, and `mcp_tool_call`. |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/`)
- **`codex.ts`** (new):
  - `CodexSandboxMode`: `'read-only' | 'workspace-write' | 'danger-full-access'`
  - `CodexApprovalPolicy`: `'on-request' | 'granular' | 'never'`
  - `CodexConfigScope`: `'project' | 'global' | 'profile'`
  - `CodexMcpServerOptions`: `bearerTokenEnvVar`, `envHttpHeaders`, `startupTimeoutSec`, `toolTimeoutSec`, `enabledTools`, `disabledTools`, `defaultToolsApprovalMode`
  - `CodexPermissionProfile`: named `[permissions.<name>]` config extending `:read-only` / `:workspace`
  - `CodexConfigSpec`: `model`, `sandboxMode`, `approvalPolicy`, `defaultPermissions`, `permissions`, `mcpServers`, `extraToml`
  - `CodexAgentsMdSpec`: `content`, `sectionId`, `target` (`'AGENTS.md' | 'AGENTS.override.md'`)
  - `CodexExecRuleSpec`: `id`, `content`, `scope`
  - `CodexConfigPack`: unified export bundle (`config`, `profileName`, `agentsMd`, `execRules`, `skills`, `mcpServers`)
  - `CodexRunOptions`: `profile`, `sandboxMode`, `approvalPolicy`, `outputSchema`, `outputLastMessage`, `images`, `addDirs`, `resumeLast`, `skipGitRepoCheck`
- **`index.ts`** (minimal additive wiring):
  - Add optional `codex?: CodexRunOptions` on `ChatRequest`.
  - Add `export * from './codex.js'`.

### 2. Core Engine (`packages/core-engine/src/codex/`)
Pure TypeScript, zero Node built-ins:
- **`mcp.ts`** (Phase 1):
  - `validateCodexMcpSpec` — wraps common `validateMcpSpec`, checks timeouts, warns on `enabled_tools` / `disabled_tools` overlap (deny overrides allow), validates `bearer_token_env_var` format.
  - `compileCodexMcpToml` — emits full `[mcp_servers.<name>]` TOML block with `bearer_token_env_var`, `env_http_headers`, timeouts, tool allow/deny lists, and `default_tools_approval_mode`.
- **`sanitize.ts`** (Phase 1):
  - `scanCodexConfig` — flags `danger-full-access`, `approval_policy = "never"` paired with write access, simultaneous `default_permissions` + `sandbox_mode`, and legacy `[profiles.*]` inline tables.
  - `scanCodexExecRules` — flags overly broad allow rules / risky shell patterns.
- **`config.ts`** (Phase 2):
  - `getCodexConfigPath(scope, profileName?)` (`.codex/config.toml`, `~/.codex/config.toml`, `~/.codex/<profile>.config.toml`).
  - `validateCodexConfig` — enforces mutual exclusivity of `sandbox_mode` vs `default_permissions`, rejects legacy inline `[profiles.*]`.
  - `compileCodexConfigToml` & non-destructive `mergeCodexConfigToml` (preserving unrelated TOML sections).
- **`agents-md.ts`** (Phase 2):
  - `mergeCodexAgentsMd` & `removeCodexAgentsMdSection` (bounded `<!-- agentlink:start:<sectionId> -->` markers).
  - `getCodexExecRulePath`, `validateCodexExecRule`, `compileCodexExecRule`.
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/codex.ts` — Phase 3)
- `previewCodexConfig`, `previewCodexMcp`, and `buildCodexExportPlan` for zero-install `.codex/` + `AGENTS.md` ZIP/FS exports (composing `createZipArchive` / `saveToDirectoryPicker`).

### 4. Native Host (`packages/native-host/src/runtime/adapters.ts` — Phase 4)
- Wire `CodexRunOptions` CLI flags (`--profile`, `--output-schema`, `-o`, `-i`, `--add-dir`, `--last`, `-s`).
- Parse `turn.started`, `turn.completed` (token usage → `result_meta`), `turn.failed` / `error`, `reasoning` → `thinking`, `file_change`, and `mcp_tool_call` → `tool_use` / `tool_result`.

---

## Execution Order

1. **Protocol**: `packages/protocol/src/codex.ts` + additive `ChatRequest.codex` + `test/protocol.test.ts`.
2. **Core Engine Phase 1**: `src/codex/{mcp,sanitize,index}.ts` + `test/codex-phase1.test.ts`.
3. **Core Engine Phase 2**: `src/codex/{config,agents-md}.ts` + `test/codex-phase2.test.ts`.
4. **Client Phase 3**: `packages/client/src/codex.ts` + tests.
5. **Native Host Phase 4**: adapter flag & JSONL parser wiring + fixture tests.
