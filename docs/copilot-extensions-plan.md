# GitHub Copilot CLI Extensions Plan

Plan for adding **GitHub Copilot CLI**–specific capabilities to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Copilot-specific code lives in dedicated files (`packages/protocol/src/copilot.ts`, `packages/core-engine/src/copilot/*`, `packages/client/src/copilot.ts`, and the Copilot adapter in `packages/native-host`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic; Copilot modules compose their exported primitives.
- **Additive protocol changes**: Only optional fields (`ChatRequest.copilot`) are added to shared types. Existing `AgentStreamEvent` variants (`tool_use`, `tool_result`, `result_meta`) are reused.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Current Support vs. Docs Gap Analysis

Currently, Copilot CLI has:
- Basic invocation in `packages/native-host/src/runtime/adapters.ts` (`copilot -p <prompt> --output-format json`, optional `--model` and `--resume=<id>`).
- Partial JSON parsing (`sessionId`, `assistant.message_delta`, `assistant.message`, `text`).
- Basic MCP config metadata in `packages/core-engine/src/mcp.ts` (`.copilot/mcp-config.json` / `~/.copilot/mcp-config.json`).
- Skill path mapping (`.github/skills`, `~/.copilot/skills`).

| Surface | Copilot Location / Format | Missing Capabilities |
| :--- | :--- | :--- |
| **CLI Tool Permissions** | `--allow-tool`, `--deny-tool` (`Kind(argument)` patterns; deny always overrides allow) | Structured allow/deny patterns and safety checks against overly broad rules (`--allow-all` / `--yolo`). |
| **Custom Agents** | `.github/agents/*.agent.md` (or `.md`), `~/.copilot/agents/` (`--agent=<name>`) | Frontmatter parser, validator, and compiler (`name`, `description`, `tools`, `model`, instructions body). |
| **Custom Instructions** | `.github/copilot-instructions.md` (also supports `AGENTS.md`, `CLAUDE.md`, `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`) | Non-destructive bounded-marker updates (matching the `CLAUDE.md` / `AGENTS.md` pattern). |
| **Hooks** | Repo/user hook definitions (e.g., `preToolUse`, lifecycle scripts) | Validation and shell-pattern risk scanning for deterministic guardrail hooks. |
| **MCP Config** | `~/.copilot/mcp-config.json`, `.mcp.json`, `.github/mcp.json`, `--additional-mcp-config` | `type: "stdio" \| "http" \| "sse"` normalization, project path options (`.mcp.json` / `.github/mcp.json`), and inline `--additional-mcp-config` compilation. |
| **Skills** | `.github/skills/`, `.agents/skills/`, `~/.copilot/skills/`, `~/.agents/skills/` | Multi-root path helpers plus Copilot-specific validation/safety wrappers. |
| **JSONL Stream Events** | `--output-format json` / `~/.copilot/session-state/<id>/events.jsonl` | `session.start`, `assistant.turn_start`, `assistant.turn_end`, `assistant.task_complete`, `tool.execution_start`, `tool.execution_complete`. |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/`)
- **`copilot.ts`** (new):
  - `CopilotAgentScope`: `'project' | 'global'`
  - `CopilotCustomAgentSpec`: `name`, `description`, `prompt`, `tools?`, `model?`, `scope?`
  - `CopilotInstructionsSpec`: `content`, `sectionId?`, `target?` (`'.github/copilot-instructions.md' | 'AGENTS.md'`)
  - `CopilotHookSpec`: `event` (e.g., `'preToolUse' | 'postToolUse' | 'sessionStart'`), `command`, `timeout?`
  - `CopilotMcpScope`: `'project' | 'github' | 'global'` (`.mcp.json`, `.github/mcp.json`, `~/.copilot/mcp-config.json`)
  - `CopilotConfigPack`: unified export bundle (`instructions`, `customAgents`, `hooks`, `skills`, `mcpServers`)
  - `CopilotRunOptions`: `agent`, `allowTools`, `denyTools`, `allowAll` (flagged high-risk), `additionalMcpConfig`, `outputFormat` (`'json' | 'text'`)
- **`index.ts`** (minimal additive wiring):
  - Add optional `copilot?: CopilotRunOptions` on `ChatRequest`.
  - Add `export * from './copilot.js'`.

### 2. Core Engine (`packages/core-engine/src/copilot/`)
Pure TypeScript, zero Node built-ins:
- **`mcp.ts`** (Phase 1):
  - `getCopilotMcpConfigPath(scope)` (`.mcp.json`, `.github/mcp.json`, `~/.copilot/mcp-config.json`).
  - `validateCopilotMcpSpec` — wraps common `validateMcpSpec`, checks `stdio` explicit `type` handling.
  - `compileCopilotMcpJson` — produces `{ mcpServers: { ... } }` matching Copilot's schema (`type: 'stdio'` included for local servers) and `--additional-mcp-config` payload.
- **`sanitize.ts`** (Phase 1):
  - `scanCopilotToolRules` — checks `--allow-tool` / `--deny-tool` `Kind(arg)` patterns, flags overly broad allows (`*`, unrestricted shell) and `allowAll` / `--yolo`, and notes deny precedence.
  - `scanCopilotHooks` — checks hook shell commands for high-risk patterns and hardcoded secrets (reusing `scanTextForSecrets`).
- **`agents.ts`** (Phase 2):
  - `getCopilotAgentPath(name, scope)` (`.github/agents/<name>.agent.md`, `~/.copilot/agents/<name>.agent.md`).
  - `validateCopilotCustomAgent`, `compileCopilotCustomAgentMarkdown`, and `parseCopilotCustomAgentMarkdown` (reusing `parseFrontmatterDocument` or a tiny local helper — avoid cross-agent coupling if we later move `parseFrontmatterDocument` to a shared util).
- **`instructions.ts`** (Phase 2):
  - `getCopilotInstructionsPath(target)` (`.github/copilot-instructions.md` or `AGENTS.md`).
  - `mergeCopilotInstructions` & `removeCopilotInstructionsSection` (bounded `<!-- agentlink:start:<sectionId> -->` markers).
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/copilot.ts` — Phase 3)
- `previewCopilotAgent`, `previewCopilotToolRules`, `previewCopilotMcp`.
- `buildCopilotExportPlan` for zero-install `.github/` (`agents/`, `copilot-instructions.md`, `skills/`, `mcp.json`) ZIP/FS exports.

### 4. Native Host (`packages/native-host/src/runtime/adapters.ts` — Phase 4)
- Wire `CopilotRunOptions` CLI flags (`--agent`, `--allow-tool`, `--deny-tool`, `--additional-mcp-config`, `--output-format`).
- Parse `tool.execution_start` → `tool_use`, `tool.execution_complete` → `tool_result`, and `session.start` / `assistant.turn_end` / `session.task_complete` into `AgentStreamEvent`.

---

## Execution Order

1. **Protocol**: `packages/protocol/src/copilot.ts` + additive `ChatRequest.copilot` + `test/protocol.test.ts`.
2. **Core Engine Phase 1**: `src/copilot/{mcp,sanitize,index}.ts` + `test/copilot-phase1.test.ts`.
3. **Core Engine Phase 2**: `src/copilot/{agents,instructions}.ts` + `test/copilot-phase2.test.ts`.
4. **Client Phase 3**: `packages/client/src/copilot.ts` + tests.
5. **Native Host Phase 4**: adapter flag & JSONL parser wiring + fixture tests.
