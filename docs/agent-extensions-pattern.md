# Agent-Specific Extension Pattern (Claude Code Reference)

This document captures the architecture and conventions used to add **Claude Code–specific** features in `@web-agent-link/protocol` and `@web-agent-link/core-engine`, so the same pattern can be replicated cleanly for other agents (`codex`, `copilot`, `gemini`, `opencode`).

---

## Core Design Rule: Strict Separation

- **Shared/common files stay agent-agnostic.** Do not add agent-only flags, frontmatter fields, config paths, or env syntaxes into common files:
  - `packages/core-engine/src/skill.ts`
  - `packages/core-engine/src/mcp.ts`
  - `packages/core-engine/src/sanitize.ts`
  - `packages/client/src/index.ts` (core methods)
  - `packages/client/src/fallback.ts` (core ZIP/FS export)
- **Agent-specific code lives in its own module/folder** named after the agent ID (`<agent>.ts` in `protocol`, `src/<agent>/*` in `core-engine`, `src/<agent>.ts` in `client`).
- **Common files expose small, reusable primitives** (e.g., `SAFE_ID_RE`, `isEnvPlaceholder`, `validateMcpSpec`, `scanBundleSafety`, `scanTextForSecrets`, `decodeBase64Strict`, `normalizeSafeRelativePath`). Agent modules compose these rather than duplicating them.
- **Additive, backward-compatible protocol changes.** Keep new fields on shared types (`ChatRequest`, `AgentStreamEvent`) optional so existing adapters, extension code, and consumers never break.

---

## Reference Layout (Claude Code)

### 1. Protocol (`packages/protocol/src/`)
| File | Responsibility |
| :--- | :--- |
| `claude.ts` | All Claude-specific types: settings, permissions, MCP approval controls, lifecycle hooks, subagents (file + inline `--agents` JSON), rules, memory (`CLAUDE.md`), output styles, extended `SKILL.md` frontmatter, unified `ClaudeConfigPack`, `ClaudeRunOptions`, usage/denial/MCP-status types, and `ClaudeProjectSummary`. |
| `index.ts` | Minimal wiring only: optional `claude?: ClaudeRunOptions` on `ChatRequest`, optional metadata fields (`toolUseId`, `input`, `output`) and additive stream event variants (`init`, `thinking`, `result_meta`) on `AgentStreamEvent`, plus `export * from './claude.js'`. |

### 2. Core Engine (`packages/core-engine/src/claude/`)
Every module is pure TypeScript (zero Node built-ins) so it runs identically in browsers and Node.

| File | Phase | Responsibility |
| :--- | :---: | :--- |
| `skill.ts` | 1 | Reusable `parseFrontmatterDocument` (YAML scalars, booleans, inline arrays, block lists, 2-space nested maps) + `parseClaudeSkillFrontmatter` for Claude's extended `SKILL.md` fields. |
| `mcp.ts` | 1 | Native env syntax (`${VAR}` / `${VAR:-default}`), `validateClaudeMcpSpec` (wraps common `validateMcpSpec`), `compileClaudeMcpAllowedTools` (`mcp__<server>__<tool>`), and non-destructive `settings.json` MCP approval helpers. |
| `sanitize.ts` | 1 | `scanClaudePermissions` (flags `bypassPermissions`, overly broad allow rules, root/home dirs), `scanClaudeHooks` (shell patterns, non-HTTPS URLs, raw secrets), and `scanClaudeSkillBundle` (wraps common `scanBundleSafety`). |
| `settings.ts` | 2 | Path map (`project` / `local` / `user`), `validateClaudeSettings`, `compileClaudeSettings`, and non-destructive deep `mergeClaudeSettings` (dedupes list rules, preserves unrelated keys and `extra`). |
| `agents.ts` | 2 | Path helper, `validateClaudeSubagent`, `compileClaudeSubagentMarkdown` / `parseClaudeSubagentMarkdown` round-trip, and `compileClaudeInlineAgents` (`--agents <json>`). |
| `rules.ts` | 2 | Path helper, `validateClaudeRule`, `compileClaudeRuleMarkdown` (with optional `paths:` globs), and bounded-marker `mergeClaudeMemory` / `removeClaudeMemorySection` for `CLAUDE.md`. |
| `output-styles.ts` | 2 | Path helper, `validateClaudeOutputStyle`, and `compileClaudeOutputStyleMarkdown` / `parseClaudeOutputStyleMarkdown` round-trip. |
| `index.ts` | 1–2 | Barrel re-exporting all Claude helpers (re-exported from `packages/core-engine/src/index.ts`). |

---

## Key Implementation Conventions

1. **Validate + Scan Separately from Compile**
   - Every config surface returns `{ valid, errors, findings }` (`ValidationResult`) where `errors` are hard schema/syntax failures and `findings` are risk severities (`info` / `warning` / `high`).
2. **Non-Destructive Merges**
   - JSON configs (`settings.json`): parse existing object, preserve unknown keys, merge nested objects (`env`, `permissions`, `hooks`), dedupe string arrays.
   - Markdown instruction files (`CLAUDE.md`): use bounded HTML comment markers (`<!-- agentlink:start:<sectionId> -->` / `<!-- agentlink:end:<sectionId> -->`) so web apps can update or remove their own block without touching user content.
3. **Round-Trip Markdown Files**
   - For markdown-with-frontmatter artifacts (subagents, output styles, rules), provide both `compile<Agent><Thing>Markdown` and `parse<Agent><Thing>Markdown` built on `parseFrontmatterDocument`.
4. **Dedicated Test Files per Phase**
   - Keep tests separated alongside the modules (`test/<agent>-phase1.test.ts`, `test/<agent>-phase2.test.ts`).
   - Run `build` + `test` on the modified package and `typecheck` on downstream packages (`@web-agent-link/client`) after each phase.

---

## Checklist to Replicate for Another Agent (`<agent>`)

1. **Inventory agent docs**: list CLI flags, config files/scopes (project/local/user), instruction/memory files, custom subagents/commands/hooks/rules, native MCP nuances, env substitution syntax, and structured stream events.
2. **Protocol (`packages/protocol/src/<agent>.ts`)**:
   - Define `<Agent>ConfigPack`, `<Agent>RunOptions`, and agent-specific config/frontmatter types.
   - Add optional `<agent>?: <Agent>RunOptions` to `ChatRequest` and re-export from `index.ts`.
   - Reuse existing `AgentStreamEvent` variants where possible; only add generic additive events if a capability isn't already represented.
3. **Core Engine Phase 1 (`packages/core-engine/src/<agent>/`)**:
   - `skill.ts` — extended frontmatter validation (if the agent adds fields beyond `name` / `description`).
   - `mcp.ts` — agent-specific env syntax, approval flags, or permission formatting wrapping common `validateMcpSpec`.
   - `sanitize.ts` — agent-specific permission/hook/command risk checks wrapping common `scanBundleSafety` and `scanTextForSecrets`.
   - Add `index.ts` and `test/<agent>-phase1.test.ts`.
4. **Core Engine Phase 2 (`packages/core-engine/src/<agent>/`)**:
   - One file per config surface (e.g., `settings.ts` / `config.ts`, `agents.ts`, `rules.ts`, etc.) following validate + scan + compile + non-destructive merge.
   - Add `test/<agent>-phase2.test.ts` and verify downstream typechecks.
5. **Client Phase 3 (`packages/client/src/<agent>.ts`)**:
   - Preview/validation helpers calling the `<agent>` core-engine modules.
   - Config-pack export planner built on top of `createZipArchive` / `saveToDirectoryPicker` / `buildCopyPrompt` from `fallback.ts` without bloating the common exports.
6. **Native Host Phase 4 (`packages/native-host/src/runtime/`)**:
   - Map `<Agent>RunOptions` to CLI flags in the agent's adapter.
   - Parse rich JSON/stream events (`init`, `tool_use`, `tool_result`, `thinking`, `result_meta`) into `AgentStreamEvent`.

---

## Current Status (Claude Code)

- **Protocol (`packages/protocol/src/claude.ts`)**: Done & tested (`6/6` tests passing).
- **Core Engine Phase 1 (`skill.ts`, `mcp.ts`, `sanitize.ts`)**: Done & tested.
- **Core Engine Phase 2 (`settings.ts`, `agents.ts`, `rules.ts`, `output-styles.ts`)**: Done & tested (`20/20` tests passing).
- **Client Phase 3 (`packages/client/src/claude.ts`)**: Done & tested (`11/11` tests passing).
- **Native Host Phase 4 (`packages/native-host/src/runtime/claude.ts` + `adapters.ts` + `router.ts`)**: Done & tested (`25/25` tests passing, including `--permission-mode default` fix).
