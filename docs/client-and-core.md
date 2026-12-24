# Component 1: Client SDK & Shared Core

**Packages:** `@web-agent-link/protocol`, `@web-agent-link/core-engine`, `@web-agent-link/client`, `@web-agent-link/core-wasm` *(Phase 4)*  
**Parent Plan:** [PLAN.md](./PLAN.md)

This component defines the single canonical contract shared across the web app, browser extension, and native host — plus the zero-dependency browser SDK and zero-install fallback. *(App-specific consumer integration lives separately in [quant-terminal-integration.md](./quant-terminal-integration.md).)*

---

## 1. Phase 1 — Workspace, Protocol & `CoreEngine` MVP

### Monorepo Setup
- [x] Initialize root workspace (`package.json`, `tsconfig.base.json`, test runner via `node:test`) covering `packages/*` and `examples/*`. *(ESLint/formatting not yet added.)*
- [x] Configure shared build scripts (`build`, `test`, `typecheck`, `validate:phase1` in topological order) and ensure `@web-agent-link/*` packages export clean ESM + `.d.ts` types.
- [x] Confirm `@web-agent-link/client` and `@web-agent-link/protocol` have **zero Node.js built-in imports**.

### `@web-agent-link/protocol`
- [x] Define canonical message & envelope types + runtime type-guard validators + exported JSON Schemas (`packages/protocol/src/schemas.ts`):
  - [x] Request envelope: `{ id, protocol, type, payload }` (`detect`, `consent.request`, `ping`, `health`, `agents.list`, `workspaces.list`, `skills.list`, `skills.sync`, `skills.remove`, `mcp.list`, `mcp.register`, `mcp.remove`, `chat.stream`, `run.cancel`).
  - [x] Response envelope: `{ id, ok, data?, error?: { code, message, retryable? } }`.
  - [x] Chunk envelope (for Host → Extension payloads > 768 KB): `{ id, kind: 'chunk', seq, total, chunk, isFinal }`.
  - [x] Normalized stream events: `run_started`, `session`, `delta`, `tool_use`, `tool_result`, `permission_request`, `stderr`, `done`, `error`.
- [x] Define domain types:
  - [x] `AgentInfo` (id, label, executable, version, capabilities: `acp` / `skills` / `mcp` / `resume` / `streamingJson`, permission modes).
  - [x] `WorkspaceInfo` (id, path, label).
  - [x] `ChatRequest` (`agentId`, `prompt`, `sessionId?`, `cwd?`, `model?`, `permissionMode?`, `skillIds?`, `mcpNames?`, `context?`).
  - [x] `SkillBundle` (`id`, `version`, `scope`, `files[]`, `wasmTools[]`, `sha256`, `signature?`).
  - [x] `McpServerSpec` (`name`, `transport`: `'http' | 'sse' | 'stdio'`, `url?`, `headers?`, `command?`, `args?`, `env?`, `scope`, `allowedTools?`).
  - [x] `WasmToolManifest` (`name`, `entry`, `sha256`, `permissions: { filesystem, network, env, maxMemoryMb, maxTimeoutMs }`).
  - [x] Standardized error codes (`NOT_INSTALLED`, `HOST_MISSING`, `ORIGIN_DENIED`, `USER_CANCELLED`, `PATH_REJECTED`, `STDIO_BLOCKED`, `DIGEST_MISMATCH`, `SIZE_LIMIT`, `EXEC_FAILED`, `TIMEOUT`, plus `INVALID_REQUEST`, `UNKNOWN_OP`, `CONCURRENCY_LIMIT`, `PROTOCOL_MISMATCH`, `DISCONNECTED`, `UNSUPPORTED`).
- [x] Export protocol version constant (`PROTOCOL_VERSION = "v1"`) and message-passing namespace (`WINDOW_CHANNEL = "agentlink.v1"`).
- [x] Unit tests validating envelope guards, constants, and JSON Schemas (`packages/protocol/test/protocol.test.ts` — 5/5 passing).

### `@web-agent-link/core-engine` (Interface + Phase 1 Skeleton)
- [x] Define `CoreEngine` interface so pure-TS (Phase 1–2) and Rust `core-wasm` (Phase 4) are drop-in interchangeable:
  - `validateSkillBundle(bundle)`
  - `computeBundleDigest(files)`
  - `scanBundleSafety(bundle)`
  - `validateMcpSpec(spec)`
  - `compileMcpForAgent(spec, agentId)`
  - `verifySignature(digest, signature, publicKeyHex)` *(returns `false` until Phase 4 `core-wasm`)*
- [x] Export pure-TS baseline implementation (`TsCoreEngine` in `packages/core-engine/src/index.ts`, 5/5 tests passing) used by both `@web-agent-link/client` and `@web-agent-link/native-host`.

---

## 2. Phase 1 — Browser SDK & Minimal Demo

### `@web-agent-link/client` (Core Messaging)
- [x] Create `packages/client/src/index.ts` exporting `AgentLinkClient`:
  - [x] `detect()`: checks extension presence, native host reachability, protocol compatibility, and origin approval status (distinguishes `no-extension` vs `no-host` vs `needs-consent` vs `ready` vs `protocol-mismatch`).
  - [x] `requestConsent()`: sends `consent.request` to extension.
  - [x] `health()`: queries host version, OS platform, active runs, engine type (`ts` / `wasm`).
  - [x] `listAgents()` and `listWorkspaces()`.
  - [x] `streamChat(req, { onEvent, signal })`: correlates stream frames by request ID, supports `AbortController` triggering `run.cancel`, and fires `onDisconnect` on `DISCONNECTED` / `HOST_MISSING`.
  - [x] `cancelRun(runId)`.
- [x] Ensure message transport verifies `event.source === window`, `event.origin === targetOrigin`, and matches `WINDOW_CHANNEL` + `PROTOCOL_VERSION`. *(Per-session nonce not added yet.)*
- [x] Handle timeouts cleanly (`detectTimeoutMs` short timeout, `requestTimeoutMs` default; stream runs wait for completion/abort).
- [x] Unit tests with a mocked transport (`packages/client/test/client.test.ts` — 5/5 passing: detect states, streaming + abort/cancel, typed errors, concurrent runs, malformed responses, `onDisconnect`).

### `examples/minimal-web/`
- [x] Build tiny framework-free HTML/JS demo page proving `@web-agent-link/client` works without React/Next.js:
  - [x] Connection status badge (`no-extension` / `no-host` / `needs-consent` / `ready`).
  - [x] Agent + workspace dropdowns.
  - [x] Prompt input, streaming output pane, collapsible stream/tool events (`<details>`), Stop button.

---

## 3. Phase 2 — Full `CoreEngine` (Skills & MCP) *(Phase 2A Completed & Verified)*

### `packages/core-engine/src/skill.ts`
- [x] Parse and validate `SKILL.md` YAML frontmatter (`name`, `description`, optional metadata); require `SKILL.md` at bundle root.
- [x] Enforce strict path canonicalization:
  - [x] Reject `..`, leading `/` or `\`, drive letters (`C:`), UNC paths, null bytes, backslashes normalized cleanly.
  - [x] Reject Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`).
  - [x] Enforce file count (`64`), individual file size (`1 MiB`), and total bundle size (`8 MiB`) caps (`SKILL_LIMITS`).
  - [x] Enforce valid UTF-8 (`TextDecoder(..., { fatal: true })`) on text/markdown files and strict base64 decoding.
- [x] Compute canonical deterministic SHA-256 tree digest (sorted POSIX paths + file byte hashes) using Web Crypto (`crypto.subtle`) so it works identically in browsers, extensions, and Node.
- [x] Map agent IDs → exact skill directory paths (`project` / `global`) for `claude`, `codex`, `copilot`, `gemini`, and `opencode` (`AGENT_SKILL_PATHS` / `getAgentSkillPaths`).

### `packages/core-engine/src/mcp.ts`
- [x] Validate `McpServerSpec`:
  - [x] Enforce server name regex (safe identifier for JSON keys / TOML sections).
  - [x] Validate `http`/`sse` URLs (require `https://` unless explicitly loopback `http://127.0.0.1` / `localhost`).
  - [x] Flag `stdio` transport clearly as privileged (`severity: 'high'` finding).
  - [x] Recommend/validate `${env:VAR}` placeholder syntax in header values (`isEnvPlaceholder`, warns on raw auth headers/env literals).
- [x] Build multi-agent config compilers:
  - [x] **Claude Code:** JSON (`./.mcp.json` or `~/.claude.json`, root `"mcpServers"`).
  - [x] **OpenAI Codex:** TOML (`~/.codex/config.toml`, table `[mcp_servers.<name>]`).
  - [x] **GitHub Copilot:** JSON (`~/.copilot/mcp-config.json`, root `"mcpServers"`).
  - [x] **Gemini CLI:** JSON (`~/.gemini/settings.json`, root `"mcpServers"`).
  - [x] **OpenCode:** JSON (`opencode.json`, root `"mcp"`).
- [x] Ensure TOML/JSON serialization handles special characters safely and preserves unrelated keys when merging (`mergeMcpConfig`, `removeMcpFromConfig`).

### `packages/core-engine/src/sanitize.ts`
- [x] Detect executable script extensions (`.sh`, `.bash`, `.zsh`, `.ps1`, `.psm1`, `.bat`, `.cmd`, `.py`, `.pyw`, `.js`, `.mjs`, `.cjs`, `.exe`, `.dll`, `.so`, `.dylib`, `.vbs`, `.wsf`) and emit quarantine warnings.
- [x] Heuristic scanner for hardcoded secrets/API keys (AWS keys, GitHub tokens, OpenAI/Anthropic keys, bearer token literals, private key blocks — allowing `${env:VAR}`).
- [x] Produce structured risk findings (`severity`: `info` | `warning` | `high`, `file`, `reason`) rendered in both client preview and extension consent UI.

### Tests
- [x] Exhaustive path-traversal and Windows-reserved-name negative test suite (`test/skill.test.ts`).
- [x] Snapshot tests verifying exact compiled JSON/TOML output and non-destructive merge/remove for all 5 agents (`test/mcp.test.ts`).
- [x] Deterministic digest, strict base64, fatal UTF-8, and size/count cap tests (`test/skill.test.ts`).
- [x] Secret-scanner positive/negative tests (raw tokens & bearer literals flagged; `${env:VAR}` allowed) (`test/sanitize.test.ts`).
- [x] Gate 2A verified: **10 / 10 `@web-agent-link/core-engine` tests passing**, **36 / 36 total monorepo tests passing**.

---

## 4. Phase 2 — Skill/MCP Client APIs & Zero-Install Fallback *(Phase 2D Completed & Verified)*

### `@web-agent-link/client` Extensions
- [x] Added methods to `AgentLinkClient`:
  - [x] `listSkills()`, `syncSkill(input)` (runs local `CoreEngine` pre-check before sending to extension), `removeSkill(input)`.
  - [x] `listMcp()`, `registerMcp(input)` (runs local `CoreEngine` pre-check first), `removeMcp(input)`.
  - [x] `previewSkill(bundle)` and `previewMcp(spec, agentId)` helpers for in-app UI previews.

### `packages/client/src/fallback.ts` (No Extension Required)
- [x] **File System Access API (`saveToDirectoryPicker` / `supportsDirectoryPicker`)** for Chrome/Edge:
  - [x] Writes `SKILL.md` + `references/` to the selected agent's project path (`.claude/skills/<id>/`, etc.) with script quarantine by default.
  - [x] Non-destructively merges compiled MCP config into the chosen folder (e.g., `.mcp.json`, `opencode.json`, `.codex/config.toml`), calling `onConfirmOverwrite` before overwriting existing files.
- [x] **Universal fallback (all browsers incl. Safari & Firefox):**
  - [x] Dependency-free pure-TS `createZipArchive` / `downloadFallbackZip` (STORE ZIP with CRC-32 + UTF-8 filenames) containing skill files, translated MCP config, and `AGENTLINK-README.md`.
  - [x] `buildCopyPrompt` generating a copy-paste prompt with inline instructions & fenced MCP config.
- [x] Updated `examples/minimal-web/` with **"Send Sample Skill"**, **"Attach Sample HTTP MCP"**, **"Test Blocked stdio MCP"**, **"List Installed"**, and **"Save to Folder / Download .zip / Copy Prompt"** controls.
- [x] Automated tests (`packages/client/test/phase2d.test.ts` — **8 / 8 client tests passing**; **46 / 46 total monorepo tests passing**).

---

## 5. Phase 4 — `core-wasm` (Rust → WASM Upgrade) *(Crate & Ed25519 Completed; `.wasm` Build Ready)*

- [x] Create `packages/core-wasm/` (Rust crate with optional `wasm` feature using `wasm-bindgen` + dual-target `scripts/build.mjs`).
- [x] Implement `skill.rs` (`SKILL.md` frontmatter, canonical path guard, SHA-256 tree digest), `mcp.rs` (validator + JSON/TOML compilers), `sanitize.rs` (secret + risky-script scanner), and `sig.rs` (Ed25519 signature verification via `ed25519-dalek`).
- [x] Add WebCrypto Ed25519 `verifySignature()` in TS `TsCoreEngine` (`packages/core-engine/src/index.ts` + test in `skill.test.ts` — **11 / 11 tests passing**).
- [x] Rust native unit tests passing (`cargo test` — **4 / 4 passing**: path guard, deterministic digest, Ed25519 round-trip, sanitize & MCP compile).
- [ ] Compile `.wasm` bundles (`pkg/web` & `pkg/node`) once `wasm-pack` + `wasm32-unknown-unknown` target are installed, then wire `@web-agent-link/client` and `@web-agent-link/native-host` onto `core-wasm` by default (keeping TS `core-engine` as JS-only fallback).
- [ ] Benchmark `.wasm` bundle size and verify MV3 CSP (`wasm-unsafe-eval`) compatibility.

---

## 6. Concurrency, Warm Sessions & Transport Upgrades (Phases 0–4)

- [x] **Protocol additions (`@web-agent-link/protocol`):** `run_queued` stream event, extended `CancelRequest` (`{ runId?, requestId? }`), extended `HealthInfo` (`queuedRuns`, `warmWorkers`, `maxConcurrentRuns`, `maxWarmWorkers`), `session.warm` / `session.close` requests, optional `isolateWorktree?: boolean`, internal `origin.revoke`, `originKey` metadata (`ORIGIN_KEY_RE`), and `PortInitMessage` for `MessageChannel`.
- [x] **Client SDK upgrades (`@web-agent-link/client`):**
  - [x] `createWindowTransport()` negotiates a dedicated `MessageChannel` (`MessagePort`) with `content.ts`, falling back seamlessly to `window.postMessage`.
  - [x] Added `warmSession(req)` and `closeSession(sessionId)` helpers for speculative Turn-1 pre-warming and teardown.
  - [x] Added `frameBatching?: 'raf' | 'none'` (`createFrameBatcher()`) for smooth multi-panel streaming UI updates.
  - [x] Captures `runId` on both `run_queued` and `run_started` so `AbortSignal` cancels queued runs immediately.
