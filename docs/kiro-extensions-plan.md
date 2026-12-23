# Kiro CLI (`kiro-cli`) Extensions Plan

Plan for adding **Kiro CLI (`kiro-cli`)** support to AgentLink following [agent-extensions-pattern.md](./agent-extensions-pattern.md).

## Guiding Rules

- **Strict separation**: All Kiro-specific code lives in dedicated files (`packages/protocol/src/kiro.ts`, `packages/core-engine/src/kiro/*`, `packages/client/src/kiro.ts`, `packages/native-host/src/runtime/kiro.ts`).
- **Common files stay untouched**: `core-engine/src/{skill,mcp,sanitize}.ts` and `client/src/{index,fallback}.ts` remain agent-agnostic.
- **Additive protocol changes**: Add optional `kiro?: KiroRunOptions` on `ChatRequest` and reuse existing `AgentStreamEvent` variants.
- **One phase at a time with validation**: Build, test, and downstream-typecheck after each phase.

---

## Feature Inventory (from Docs)

| Surface | Kiro Location / Format | Capabilities to Support |
| :--- | :--- | :--- |
| **Headless CLI** | `kiro-cli chat --no-interactive --output-format stream-json` | Non-interactive execution, `--trust-tools`, `--trust-all-tools` (gated), `--agent`, `--model`, `--sandbox`, `--require-mcp-startup`. |
| **ACP** | `kiro-cli acp` (`--agent-engine v1\|v2\|v3`) | Flag `acp: true` on adapter capabilities; engine version awareness. |
| **Custom Agents** | `.kiro/agents/<name>.json` or `.md`, `~/.kiro/agents/` | Validator and compiler for custom agent definitions (prompt, permissions, model). |
| **Steering** | `.kiro/steering/*.md` | Markdown steering rule validator, compiler, and non-destructive managed-section merge. |
| **Hooks** | `.kiro/hooks/*.json`, `~/.kiro/hooks/*.json` | Versioned JSON hook files (`version: "v1"`, `trigger: "PostFileSave"`, `matcher`, `action: { type: "command", command }`) with risk scanning. |
| **MCP Config** | `.kiro/settings/mcp.json` | Standard `mcpServers` JSON plus Kiro-specific `autoApprove: string[]` tool allowlist. |

---

## Planned File Layout

### 1. Protocol (`packages/protocol/src/kiro.ts`)
- `KiroScope`: `'project' | 'global'`
- `KiroAgentEngine`: `'v1' | 'v2' | 'v3'`
- `KiroMcpServerSpec`: extends `McpServerSpec` with optional `autoApprove?: string[]`
- `KiroCustomAgentSpec`: `{ name: string; description?: string; prompt: string; model?: string; tools?: string[]; scope?: KiroScope }`
- `KiroSteeringSpec`: `{ id: string; content: string; sectionId?: string }`
- `KiroHookEntry`: `{ name: string; trigger: string; matcher?: string; action: { type: 'command'; command: string } }`
- `KiroHookFileSpec`: `{ id: string; version: 'v1'; hooks: KiroHookEntry[]; scope?: KiroScope }`
- `KiroConfigPack`: `{ agents?, steering?, hooks?, mcpServers? }`
- `KiroRunOptions`: `{ agent?: string; trustTools?: string[]; trustAllTools?: boolean; sandbox?: boolean; requireMcpStartup?: boolean; outputFormat?: 'stream-json' | 'text'; agentEngine?: KiroAgentEngine }`
- Add optional `kiro?: KiroRunOptions` on `ChatRequest` and `export * from './kiro.js'` in `packages/protocol/src/index.ts`.

### 2. Core Engine (`packages/core-engine/src/kiro/`)
- **`mcp.ts`** (Phase 1): `getKiroMcpConfigPath()`, `validateKiroMcpSpec`, `compileKiroMcpJson` (emits `autoApprove`), `mergeKiroMcpJson`.
- **`sanitize.ts`** (Phase 1): `scanKiroHooks` (high-risk shell patterns & secrets), `scanKiroRunOptions` (flags `trustAllTools: true` as high-risk).
- **`agents.ts`** (Phase 2): `getKiroAgentPath(name, scope)`, `validateKiroAgent`, `compileKiroAgentJson`.
- **`steering.ts`** (Phase 2): `getKiroSteeringPath(id)`, `validateKiroSteering`, `mergeKiroSteering`, `removeKiroSteeringSection`, `getKiroHookPath(id, scope)`, `validateKiroHookFile`, `compileKiroHookFileJson`.
- **`index.ts`**: barrel re-exported from `packages/core-engine/src/index.ts`.

### 3. Client (`packages/client/src/kiro.ts` — Phase 3)
- `previewKiroAgent`, `previewKiroSteering`, `previewKiroHookFile`, `previewKiroMcp`.
- `buildKiroExportPlan`, `downloadKiroPackZip`, `buildKiroCopyPrompt`, `saveKiroPackToDirectory` (exports `.kiro/agents/`, `.kiro/steering/`, `.kiro/hooks/`, `.kiro/settings/mcp.json`).

### 4. Native Host (`packages/native-host/src/runtime/kiro.ts` — Phase 4)
- Register `'kiro'` builtin adapter (`command: 'kiro-cli'`, `capabilities: { acp: true, skills: false, mcp: true, resume: false, streamingJson: true }`).
- `buildKiroArgs` (`chat --no-interactive`, `--trust-tools`, `--trust-all-tools` gated behind `allowUnsafeModes`, `--agent`, `--model`, `--sandbox`, `--require-mcp-startup`, `--output-format`).
- `createKiroStreamParser` (JSONL parsing + plain-text fallback).

---

## Execution Order
1. **Protocol**: `packages/protocol/src/kiro.ts` + additive `ChatRequest.kiro` + tests.
2. **Core Engine Phase 1**: `src/kiro/{mcp,sanitize,index}.ts` + tests.
3. **Core Engine Phase 2**: `src/kiro/{agents,steering}.ts` + tests.
4. **Client Phase 3**: `packages/client/src/kiro.ts` + tests.
5. **Native Host Phase 4**: `src/runtime/kiro.ts` + adapter registration + tests.
