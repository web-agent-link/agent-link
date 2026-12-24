# Component 3: Native Host & Installers

**Package:** `@web-agent-link/native-host`  
**Packaging:** `installers/` *(Phase 4 standalone binary + signed `.exe`/`.dmg`/`.pkg`)*  
**Parent Plan:** [PLAN.md](./PLAN.md)

The native host is a tiny, **on-demand** local executable launched by the browser via Native Messaging (`stdin`/`stdout`). It holds zero open TCP ports, requires zero background daemons, and exits automatically when idle (`0%` CPU, `0 MB` RAM).

---

## 1. Phase 1 — Framing, Process Core & Chat MVP

### Native Messaging Framing (`src/protocol.ts`)
- [x] Implement exact Chrome/Firefox Native Messaging wire codec:
  - [x] Read 4-byte little-endian uint32 length header + UTF-8 JSON payload from `process.stdin`.
  - [x] Write 4-byte little-endian uint32 length header + UTF-8 JSON payload to `process.stdout`.
  - [x] **Strict rule:** Never write debug logs to `stdout`; all diagnostics go to `stderr`. *(Rotating file logger `~/.agentlink/logs/host.log` deferred to Phase 3.)*
  - [x] Enforce inbound frame sanity cap (≤ 64 MiB).
- [x] Implement outbound **chunk splitter** for Host → Extension messages:
  - [x] Automatically split any serialized JSON payload > 768 KB into `{ id, kind: 'chunk', seq, total, chunk, isFinal }` frames (safely below Chromium's 1 MB hard limit).
- [x] Handle clean shutdown on `stdin` EOF / `SIGTERM` / `SIGINT` (cancels active runs and exits `0`) + optional idle-exit timer (`AGENTLINK_IDLE_EXIT_MS`).

### Request Router & Concurrency (`src/router.ts`)
- [x] Dispatch canonical `@web-agent-link/protocol` v1 requests:
  - [x] `ping` → `{ ok: true, protocol: "v1" }`
  - [x] `health` → version, OS platform/arch, engine (`ts`/`wasm`), active run count.
  - [x] `agents.list` → detected installed agents & capabilities.
  - [x] `workspaces.list` → allowlisted working directories (`~/.agentlink/config.json` + safe defaults).
  - [x] `chat.stream` → start agent turn, stream normalized events.
  - [x] `run.cancel` → terminate in-flight process tree.
- [x] Implement resource limits: max prompt size (`256 KiB`), per-session execution lock (`activeSessions`), max concurrent runs (default `2`), wall-clock timeout.

### Safe Process Spawner (`src/process.ts`)
- [x] Never use `shell: true` — always `spawn(executable, argsArray, { shell: false, cwd })`.
- [x] Implement cross-platform binary resolution (`src/runtime/resolve-bin.ts`):
  - [x] Native `.exe` on Windows (`claude.exe`, `codex.exe`, `copilot.exe`) executed directly.
  - [x] Unwrap npm `.ps1`/`.cmd` shims on Windows (verified live with `gemini.cmd` → `node <entry.js>`, avoiding `cmd.exe /c`).
  - [x] Resolve POSIX `PATH` + common install locations (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`).
- [x] Implement clean process-tree kill on cancel / shutdown:
  - [x] Windows: `taskkill /T /F /PID <pid>`.
  - [x] POSIX: detached process group `SIGTERM` → grace period → `SIGKILL`.
- [x] Enforce `fs.realpathSync` workspace jail on every `cwd` passed to `spawn`.

### Dev Registration Script (Phase 1 Local Testing)
- [x] Add `scripts/register-dev.ts` (Windows `HKCU`, macOS `Application Support`, Linux `~/.config` / `~/.mozilla`) pointing Chrome/Edge/Brave/Firefox to local dev host wrapper + dev extension ID.
- [x] Add matching `scripts/unregister-dev.ts` for clean teardown.

---

## 2. Phase 1 — Agent Detection & Runtime Adapters

### Adapter Interface (`src/runtime/types.ts`)
- [x] Define `AgentAdapter`: `id`, `label`, `capabilities` (`acp`, `skills`, `mcp`, `resume`, `streamingJson`), `detect()`, `buildCommand(resolved, req)`, `createParser(emit, sessionId)`.
- [ ] Integrate **`@agentclientprotocol/sdk`** (ACP) as primary structured integration where supported *(Phase 1 uses verified direct CLI adapters first; ACP `session/new` & `mcpServers` injection scheduled with Phase 2/3)*.
- [x] Provide graceful fallback to **plain-text stdout streaming** if structured JSON output is unavailable or unparseable.

### Agent Adapters (`src/runtime/adapters.ts`)
- [x] `claude` — Claude Code (`2.1.353`, `claude.exe` verified live); `-p`, `--output-format stream-json`, `--verbose`, `--include-partial-messages`, `--permission-mode`, `--resume`.
- [x] `codex` — OpenAI Codex (`0.169.0`, `codex.exe` verified live); `exec`, `--json`, `-s`, `-C <cwd>`, `--skip-git-repo-check`, `resume`.
- [x] `copilot` — GitHub Copilot CLI (`1.0.112`, `copilot.exe` verified live); `-p`, `--output-format json`, `--resume=<id>`, `--model`.
- [x] `gemini` — Gemini CLI (`0.1.14`, `gemini.cmd` unwrapped to `node <entry.js>` verified live); `-p`, `-s`, `-m`.
- [x] `opencode` — OpenCode (`opencode run`, `--model`, `--session`; not installed locally — arg-builder unit-tested).
- [x] `custom` — User-defined entries from `~/.agentlink/config.json` (allowlisted command + arg array template + plain-text stream).
- [x] Enforce safe permission defaults (`read-only` / `default`); never enable bypass/yolo flags (`--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--allow-all`).

### Phase 1 Tests
- [x] Framing round-trip tests (partial/coalesced chunks, max frame rejection, > 2.2 MB chunk splitting keeping every frame < 1 MB) (`test/framing.test.ts` — 3/3 passing).
- [x] Arg-array builder unit tests for all 6 adapters (`claude`, `codex`, `copilot`, `gemini`, `opencode`, `custom`), shim unwrapping, workspace escape rejection, and per-session execution lock (`test/router-and-adapters.test.ts` — 5/5 passing).
- [x] Mock CLI streaming + mid-run cancellation tests (`router-and-adapters.test.ts`), **real child + grandchild orphan-process tree kill test** (`test/process-kill.test.ts` — 1/1 passing), and real spawned `stdin`/`stdout` E2E test (`test/phase1-e2e.test.ts` — 1/1 passing).
- [x] Live `agents.list` smoke test against locally installed `claude`, `codex`, `copilot`, and `gemini` (all 4 detected cleanly). *(10/10 native-host tests passing; manual browser prompt round-trip check left to user.)*

---

## 3. Phase 2 — Skill Installer, MCP Injector & Security Hardening *(Phase 2B Completed & Verified)*

### Security Core (`src/security.ts`)
- [x] Re-run `CoreEngine` validation on the host for every `skills.sync` and `mcp.register` (never trust browser/extension checks alone).
- [x] Enforce `fs.realpathSync` containment jail before creating, overwriting, or deleting any file or directory.
- [x] Reject symlinks, junctions (`assertNoSymlinkInSubpath`), and writes outside agent skill directories or session temp root.
- [x] Maintain lockfile (`~/.agentlink/lock.json` via `LockfileStore`) recording managed skill IDs, scopes, target paths, installed SHA-256 digests, and redacted MCP metadata (no raw secrets stored).

### Skill Installer (`src/skills.ts`)
- [x] Implement `skills.list`, `skills.sync`, `skills.remove` (serialized via `NativeHostRouter` mutation queue to prevent back-to-back `lock.json` races):
  - [x] **`session` scope (default):** stage files into isolated temp folder (`~/.agentlink/sessions/<sessionId>/skills/<id>/`) with `cleanupSessionSkills(sessionId)` helper.
  - [x] **`project` scope:** install atomically (stage temp → swap → rollback on failure) into `<workspace>/<agent-project-dir>/<id>/`.
  - [x] **`global` scope:** install atomically into `~/<agent-global-dir>/<id>/`.
- [x] Target paths (via `CoreEngine` `AGENT_SKILL_PATHS`):
  - [x] Claude Code: `.claude/skills/` / `~/.claude/skills/`
  - [x] OpenAI Codex: `.codex/skills/` / `~/.codex/skills/`
  - [x] GitHub Copilot: `.github/skills/` / `~/.copilot/skills/`
  - [x] Gemini CLI: `.gemini/skills/` / `~/.gemini/skills/`
  - [x] OpenCode: `.opencode/skills/` / `~/.config/opencode/skills/`
- [x] Quarantine executable scripts (`.sh`, `.py`, `.ps1`, `.bat`, `.js`, etc.) by default — skipped unless explicit `allowScripts: true` is passed after user approval; quarantined paths recorded in lockfile.
- [x] Rollback cleanly on partial write/swap failure; refuse `skills.remove` for unmanaged directories (lockfile-checked).

### MCP Injector (`src/mcp.ts`)
- [x] Implement `mcp.list`: returns **redacted metadata only** (`headerKeys`, `envKeys`, `url`, `transport`, `scope`, `allowedTools` — never raw header values, tokens, or env secrets).
- [x] Implement `mcp.register`:
  - [x] **Block `stdio` MCP by default** (`STDIO_BLOCKED`) unless `allowStdioMcp: true` in local config *and* `stdioApproved: true` is passed.
  - [x] **Preferred — Ephemeral session staging:** stages spec strictly in memory (`sessionSpecs`) and exports `buildAcpMcpServersPayload()` matching ACP `session/new` `mcpServers` schema. *(Live ACP JSON-RPC session loop for `copilot --acp` / `gemini --experimental-acp` remains a follow-on wiring step.)*
  - [x] **Optional — Persistent native install:** uses `CoreEngine` `mergeMcpConfig`, writes timestamped `.bak` backup before modifying existing config, atomic temp→rename swap preserving unrelated keys:
    - [x] Claude Code: `./.mcp.json` or `~/.claude.json` (`"mcpServers"`)
    - [x] OpenAI Codex: `~/.codex/config.toml` (`[mcp_servers]`)
    - [x] GitHub Copilot: `~/.copilot/mcp-config.json` (`"mcpServers"`)
    - [x] Gemini CLI: `~/.gemini/settings.json` (`"mcpServers"`)
    - [x] OpenCode: `opencode.json` (`"mcp"`)
- [x] Implement `mcp.remove`: removes only bridge-managed entries (verified via lockfile), preserving unrelated JSON/TOML entries.

### Phase 2 Security Tests (`test/phase2b-security.test.ts`)
- [x] Zip-slip (`../../.ssh/authorized_keys`), absolute path, UNC/drive path, and Windows reserved name rejection tests.
- [x] Symlink / junction escape rejection test.
- [x] Tampered SHA-256 digest rejection test (`DIGEST_MISMATCH`).
- [x] Script quarantine default vs explicit `allowScripts: true` + session cleanup + unmanaged removal rejection.
- [x] Blocked `stdio` MCP test (default blocked + requires both `config.allowStdioMcp` and `stdioApproved`).
- [x] Persistent config merge + timestamped `.bak` backup + clean removal tests across JSON (`claude`) and TOML (`codex`).
- [x] Secret redaction test verifying neither `mcp.list` nor `lock.json` leaks raw header/env secret values.
- [x] Spawned `agentlink-host` binary E2E test (`AGENTLINK_HOME` isolated) running `skills.sync`/`list`/`remove` and `mcp.register`/`list`/`remove` over binary `stdin`/`stdout` (**14 / 14 `@web-agent-link/native-host` tests passing**).

---

## 4. Phase 3 — Reliability, Diagnostics & Session Persistence *(Phase 3A Completed & Verified)*

- [x] Persist lightweight session metadata (`~/.agentlink/sessions.json` via `SessionStore`): bridge `sessionId`, agent ID, CLI resume ID (`agentSessionId`), cwd, attached `skillIds`/`mcpNames`, timestamps — no raw prompts or transcripts stored.
- [x] Sweep stale `session`-scoped temp skill directories on host startup (`sweepStaleSessionDirs()`, default 24h expiry, prunes orphaned `lock.json` entries).
- [x] Add rotating file logger (`~/.agentlink/logs/host.log` via `RotatingLogger`, default `1 MiB` × `3` files) with secret redaction (Bearer literals, `sk-*`, `gh[pousr]_*`, `AKIA*`, private keys; preserves `${env:VAR}`).
- [x] Add `--doctor` / `--doctor --json` CLI diagnostic mode (`src/doctor.ts`) printing detected agents, Node/binary paths, registered browser manifests (Chrome/Edge/Brave/Firefox), workspace allowlist, redacted lockfile summary, and session count.
- [x] Build CLI compatibility matrix test fixtures (`test/cli-fixtures.test.ts`) covering real streaming JSONL/text quirks across `claude`, `codex`, `copilot`, and `gemini` (plus malformed JSON fallback & stderr).
- [x] Validation Gate 3A passed: **22 / 22 `@web-agent-link/native-host` tests passing** + live `--doctor` verified (4 agents, 4 browser manifests, redacted lockfile summary).

---

## 5. Phase 4 *(Optional)* — WASI Skill Tool Sandbox

> Build only if real consumer usage confirms a real need to run untrusted third-party executable helper tools locally inside skill bundles.

- [ ] Create `src/wasm-tools.ts` embedding a capability-based WASI runtime (**Extism** or **Wasmtime** with WASI Preview 2).
- [ ] Parse & enforce `WasmToolManifest` permissions:
  - [ ] Default deny: zero filesystem mounts, zero outbound network, zero env vars, zero clock/random unless declared & user-approved.
  - [ ] Explicit host-mediated HTTP allowlist if `network` is granted (`wasi:http`).
  - [ ] Enforce CPU "fuel" limit, linear memory cap (`maxMemoryMb`), and wall-clock timeout (`maxTimeoutMs`).
- [ ] Verify SHA-256 digest (and optional Ed25519 signature) before instantiating any `.wasm` module.
- [ ] Start an ephemeral in-session local MCP server (bound strictly to loopback or stdio pipe owned by the host) exposing each approved `.wasm` tool as a normal MCP tool injected via ACP `session/new`.
- [ ] Destroy sandbox memory & tear down tool server immediately on session end.
- [ ] Add sandbox escape / infinite-loop / OOM / denied-network negative tests.

---

## 6. Phase 4 — Standalone Binary & Signed Installers

### Single Self-Contained Binary
- [x] Bundle `agentlink-host` into a single self-contained file (`npm run bundle:standalone` → `dist/standalone/agentlink-host.cjs`, verified live with `--doctor`).
- [x] Provide Node 22 SEA config (`installers/windows/sea-config.json`) to compile a zero-Node native executable (`agentlink-host.exe` / macOS / Linux).
- [ ] Inject SEA blob & verify final native binary cold-start time on a machine with no Node.js installed.

### Per-User Installers (No Admin Password, No Background Service)
- [x] **Windows (`installers/windows/agentlink.iss`):** Inno Setup per-user installer template (no admin, installs under `%LOCALAPPDATA%\AgentLink\`, registers Chrome/Edge/Brave/Firefox `HKCU` keys, clean uninstaller).
- [x] **macOS (`installers/macos/install.sh` + `uninstall.sh`):** per-user script installing under `~/Library/Application Support/AgentLink/` and registering Chrome/Edge/Brave/Firefox manifests.
- [x] **Linux (`installers/linux/install.sh` + `uninstall.sh`):** per-user script installing under `~/.local/share/agentlink/` and registering Chrome/Chromium/Edge/Brave/Firefox manifests.
- [x] Documented packaging & release checklist in [installers/README.md](../installers/README.md).
- [ ] **Code signing & notarization (external certs required):**
  - [ ] Authenticode-sign Windows binary & Inno Setup installer.
  - [ ] Sign + Apple Developer ID notarize macOS binary & `.pkg`/`.dmg`.
- [ ] **Developer shortcuts (secondary option):** publish `npx @web-agent-link/setup`, `winget` manifest, and Homebrew tap.
- [ ] End-to-end clean-VM verification on Windows and macOS with zero Node.js installed.

---

## 7. Concurrent Connections & Warm Worker Pool (Option B — Phases 0–4)

- [x] **Non-blocking host I/O:** Async cached parallel binary discovery (`BinaryCache` in `src/runtime/resolve-bin.ts`), async `keystore`, serialized async `RotatingLogger`, cached `resolveAllowedWorkspaceAsync()`, and debounced atomic `SessionStore`.
- [x] **`RunScheduler` (`src/scheduler.ts`):** Global cap (`maxConcurrentRuns: 4`), per-agent cap (`maxConcurrentPerAgent: 2`), bounded FIFO queue (`maxQueuedRuns: 16`) with non-HoL wakeup, and overlapping path-ancestry / `.git`-root write locks (`sameCwdWritePolicy: 'queue' | 'reject'`).
- [x] **Fair low-latency framing (`src/coalescer.ts`, `src/protocol.ts`):** Leading-edge `0ms` TTFT + `16ms` trailing delta coalescing, O(1) `Buffer[]` `NativeFrameDecoder`, escape-safe `<= 960_000`-byte chunking, and Two-Lane Priority + DRR `NativeOutboundWriter` with `drainCount` tracking.
- [x] **Warm `WorkerPool` (`src/runtime/worker-pool.ts`):** `sessionKey`-scoped LRU + TTL (`maxWarmWorkers: 4`, `workerIdleTtlMs: 300_000`) with `session.warm` / `session.close` and non-destructive cancellation across:
  - Claude duplex `stream-json` (`src/runtime/claude.ts`: `control_request` `interrupt`, `>128 KiB` Turn-2+ recycle guard, `task-notification` filter).
  - ACP v1 JSON-RPC 2.0 (`src/runtime/acp.ts`: `protocolVersion: 1`, `session/resume` + muted `session/load`, explicit `session/set_model`, ephemeral `mcpServers`).
  - Codex `app-server` (`src/runtime/codex-app-server.ts`: headerless JSON-RPC, live `item/agentMessage/delta`, `turn/interrupt`, opt-in `enableSharedCodexAppServer: false` per-`originKey` multi-thread multiplexer).
- [x] **Optional Git worktree isolation (`src/worktrees.ts`):** Opt-in `isolateWorktree?: boolean` creating ephemeral detached worktrees under `~/.agentlink/worktrees/<sessionKey>`, swept by `sweepStaleSessionDirs()`.
- [x] **Diagnostics & redacted metrics (`src/doctor.ts`, `src/logger.ts`, `scripts/bench-concurrency.ts`):** `--doctor` / `--doctor --json` reports per-CLI `transportMode` and concurrency/pool config; `RotatingLogger.metric()` records redacted `run_complete`, `worker_evict`, and `host_shutdown` (`drainCount`) metrics.
