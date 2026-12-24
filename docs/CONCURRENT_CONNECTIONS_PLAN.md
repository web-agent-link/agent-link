# Concurrent & Low-Latency Host Connections Plan (Option B)

**Status:** Revised Draft (Post-Audit & Protocol Research)  
**Scope:** `@web-agent-link/native-host`, `@web-agent-link/extension`, `@web-agent-link/protocol`, `@web-agent-link/client`  
**Selected Architecture:** **Option B — Hybrid Single-Host Multiplexer + Warm CLI Worker Pool**  
**Related Docs:** [PLAN.md](./PLAN.md) · [native-host.md](./native-host.md) · [extension.md](./extension.md) · [SECURITY_MODEL.md](./SECURITY_MODEL.md)

---

## 1. Executive Summary & Goals

Today, AgentLink disconnects and terminates `agentlink-host` on almost every request batch and spawns a brand-new CLI subprocess on every single prompt turn. While simple, this adds repeated cold-start latency (`0.5–4s+` per turn), blocks the single host event loop during synchronous binary discovery and disk/keystore operations, lacks fair queueing/workspace locking for parallel runs, and contains several concurrency, framing, and cross-origin isolation bugs across `content.ts`, `BridgeRouter`, `NativeHostRouter`, and CLI stream parsers.

This plan implements **Option B**: keeping a **single on-demand `agentlink-host` process** over `stdin`/`stdout` (preserving the zero-port, zero-daemon security contract) while upgrading the full 6-hop browser-to-agent pipeline to:

1. **Eliminate all concurrency, framing, and isolation bugs (Phase 0):**
   - Async cached binary discovery, async `keystore` / `RotatingLogger` / `realpath` I/O, and debounced atomic `SessionStore` flushes.
   - Compact host wire request IDs (`h_1`, `h_2`, …) avoiding the 128-char `RequestEnvelope.id` cap and colon collisions.
   - Persistent `TRUSTED_CONTEXTS` HMAC `originKey` (`o_<16hex>`) and filesystem-safe `sessionKey` (`${originKey}__${sessionId}`) isolating `SessionStore`, `SkillManager` session dirs, `McpManager.sessionSpecs`, `RunScheduler`, and `WorkerPool` across web origins and MV3 Service Worker restarts.
   - Service Worker crash/suspend recovery in `content.ts` (so `streamChat()` never hangs forever), `revokeOrigin()` active-run cancellation, tab-close & pre-start cancellation, live partial-delta deduplication in `claude`/`copilot`/`cursor`, `0600` temp-file `--mcp-config` injection (preventing secret leakage in `ps`), `\n`-only NDJSON line scanning, O(1) amortized inbound frame decoding, and outer-JSON-escape-safe `< 1 MB` outbound chunking.
2. **Deliver zero-jitter, sub-frame multi-stream IPC (Phase 1):**
   - Coordinate concurrent runs via `RunScheduler` (global + per-agent caps, FIFO queue with non-blocking lookahead, cancel-while-queued, effective mutability + path-ancestry/git-root write locks).
   - **Leading-edge immediate (`0ms` TTFT) + `16ms` frame-aligned trailing delta coalescing** paired with a **Two-Lane Priority + Deficit Round-Robin `NativeOutboundWriter`** so large tool outputs on one session never Head-of-Line (HoL) block token streams or `ping`/`run.cancel` control frames on other sessions.
   - **Point-to-point `MessageChannel` (`MessagePort`)** fast-path between `@web-agent-link/client` and `content.ts` (eliminating global `window.postMessage` listener fan-out on the web app's main thread), plus a scoped `25s` warm-window keepalive protecting Firefox MV3 Event Pages from premature 30s suspension while still exiting cleanly after `hostIdleDisconnectMs`.
3. **Keep active CLI sessions warm via persistent bidirectional transports (Phase 2 & Phase 3):**
   - **Claude Code:** Duplex `stream-json` with `control_request` graceful turn interrupt (preserving the warm process across cancellations!), dynamic `set_permission_mode`/`set_model`, `--permission-prompt-tool stdio`, `>128 KiB` turn-2+ stdin truncation guard, and autonomous `task-notification` result filtering.
   - **ACP v1 CLIs (`copilot`, `gemini`, `opencode`, `cursor-agent`, `kiro-cli`, `grok`):** Explicit `protocolVersion: 1` negotiation over zero-dependency `jsonrpc-stdio.ts`, preferring non-replaying `session/resume` over history-replaying `session/load`, and wiring ephemeral in-memory `mcpServers` end-to-end.
   - **OpenAI Codex:** Per-session warm `codex app-server` in Phase 2 Wave 2 (unlocking `0ms` warm turns, real-time `item/agentMessage/delta` token streaming, `turn/interrupt`, and `turn/steer`), followed by benchmark-gated shared multi-thread `codex app-server` + optional Git worktree isolation in Phase 3.
   - **Speculative UI Pre-Warming (`session.warm`):** Booting the host + worker on agent selection / input focus drops **Turn-1 perceived startup latency toward `~0ms`**, not just Turn 2+.
4. **Preserve strict security & tiny footprint:** Zero open TCP ports, zero background daemon, cross-origin isolation enforced independently of web page inputs, and **zero new required runtime npm dependencies** (`dist/standalone/agentlink-host.cjs` stays `~90–115 KB`).

---

## 2. Current Bottlenecks & Bugs (Full Codebase Audit)

| # | Layer | Issue | Impact | Current Location |
| --- | --- | --- | --- | --- |
| **1** | **Host lifecycle** | `BridgeRouter.maybeReleaseNativePort()` disconnects `nativePort` as soon as `requestRoutes.size === 0 && internalWaiters.size === 0`. | Kills the entire host process after *every* `health`, `agents.list`, or finished turn—destroying warm state and repeating Node/SEA cold start. | [bridge-router.ts](../packages/extension/src/core/bridge-router.ts#L121-L126) |
| **2** | **Per-turn CLI cold start** | `spawnSafeProcess()` spawns a fresh OS process per turn and calls `stdin.end()` immediately; `codex.ts` uses `codex exec` which only emits text on `item.completed`. | Pays full CLI startup (runtime, config, MCP init, auth) every turn; prevents live token streaming in Codex, mid-turn steering, interactive permissions, and ACP `mcpServers`. | [process.ts](../packages/native-host/src/process.ts#L50-L74), [codex.ts](../packages/native-host/src/runtime/codex.ts#L139-L143) |
| **3** | **Event-loop blocking I/O** | Sync `execFileSync` in `resolve-bin.ts` (9 CLIs probed sequentially in `agents.list`) and `keystore.ts` (`security`/`secret-tool`); sync `statSync`/`appendFileSync` in `logger.ts`; uncached `realpathSync` in `security.ts`. | Freezes the single host event loop (stalling *all* active token streams across tabs) for hundreds of ms to seconds, especially on Windows / OneDrive / Defender paths. | [resolve-bin.ts](../packages/native-host/src/runtime/resolve-bin.ts#L55-L116), [router.ts](../packages/native-host/src/router.ts#L162-L170), [keystore.ts](../packages/native-host/src/keystore.ts#L132-L143), [logger.ts](../packages/native-host/src/logger.ts#L42-L74), [security.ts](../packages/native-host/src/security.ts#L106-L130) |
| **4** | **Binary lookup mismatch** | `handleChatStream()` calls `this.resolveExecFn(adapter.id)` instead of the adapter's CLI command name. | `cursor` (`cursor-agent`), `kiro` (`kiro-cli`), and custom agents with `command !== id` pass `agents.list` but fail `chat.stream` with `NOT_INSTALLED`. | [router.ts](../packages/native-host/src/router.ts#L322), [adapters.ts](../packages/native-host/src/runtime/adapters.ts#L132-L158) |
| **5** | **SW disconnect hangs `streamChat` forever** | `content.ts` clears `pagePort` and `activeRunIds` silently on `port.onDisconnect` without emitting error envelopes; `AgentLinkClient.streamChat()` uses `timeoutMs = 0`. | If the MV3 Service Worker suspends, reloads, or crashes mid-stream, in-flight `streamChat()` promises **hang forever** and `client.onDisconnect` never fires. | [content.ts](../packages/extension/src/content.ts#L36-L39), [client/src/index.ts](../packages/client/src/index.ts#L384) |
| **6** | **Live duplicate text emission** | With `--include-partial-messages`, Claude emits `stream_event` (`text_delta`/`thinking_delta`) *and then* a completed `assistant` message with full `text`/`thinking` blocks; Copilot emits `assistant.message_delta` *and* `assistant.message`. | Real live Claude and Copilot runs **emit every assistant text/thinking block twice** (hidden in unit tests because synthetic fixtures omitted the completed `assistant` text block). | [claude.ts](../packages/native-host/src/runtime/claude.ts#L53), [claude.ts](../packages/native-host/src/runtime/claude.ts#L190-L238), [copilot.ts](../packages/native-host/src/runtime/copilot.ts#L65-L72) |
| **7** | **Cross-origin session bleed & MCP/skill gaps** | `SessionStore`, `SkillManager` session dirs, and `McpManager.sessionSpecs` use raw page-supplied `sessionId`; `McpManager.clearSession()` wipes *all* session MCP lock entries; `handleChatStream()` stores `skillIds`/`mcpNames` without passing staged session MCPs/skills to CLIs; `--mcp-config` passes inline JSON on `argv`. | Origin B can pass `sessionId: "main"` and **hijack Origin A's `agentSessionId` transcript**; clearing one session wipes others' lock entries; staged session MCPs aren't active in Claude/Copilot; inline `--mcp-config` leaks auth headers in `ps`. | [router.ts](../packages/native-host/src/router.ts#L328-L395), [sessions.ts](../packages/native-host/src/sessions.ts#L57-L93), [skills.ts](../packages/native-host/src/skills.ts#L86-L94), [mcp.ts](../packages/native-host/src/mcp.ts#L115-L120), [claude.ts](../packages/native-host/src/runtime/claude.ts#L110-L112) |
| **8** | **Cross-tab request ID collision & 128-char cap** | `BridgeRouter.requestRoutes` is keyed directly by page-supplied `raw.id`; `isRequestEnvelope()` rejects `id.length > 128`. | Two tabs can collide on request IDs and cross-talk; naive `${portId}:${raw.id}` prefixing overflows `128` chars on valid long client IDs and fails host validation. | [bridge-router.ts](../packages/extension/src/core/bridge-router.ts#L59), [bridge-router.ts](../packages/extension/src/core/bridge-router.ts#L401), [protocol/src/index.ts](../packages/protocol/src/index.ts#L371-L381) |
| **9** | **Orphaned runs on tab close & `revokeOrigin`** | `BridgeRouter.unregisterPort()` and `revokeOrigin()` delete entries from `requestRoutes` without sending `run.cancel`; `content.ts` clears *all* `activeRunIds` when *any* `done` arrives; `AgentLinkClient` & `content.ts` ignore `run_queued`. | Closed tabs and **revoked origins** (when another origin keeps `nativePort` open!) leave CLI processes running uncancelled; finishing Run 1 in a tab drops `beforeunload` tracking for Run 2; queued runs cannot be aborted. | [bridge-router.ts](../packages/extension/src/core/bridge-router.ts#L77-L119), [content.ts](../packages/extension/src/content.ts#L22-L25), [client/src/index.ts](../packages/client/src/index.ts#L375-L391) |
| **10** | **Lock/cleanup & NDJSON `readline` bugs** | `cancelAll()` clears `activeRuns` without clearing `activeSessions`; `process.ts` uses `readline.createInterface`, which splits lines on Unicode `U+2028`/`U+2029`. | Stale session locks if `cancelAll()` runs without exit; valid UTF-8 NDJSON lines containing `U+2028`/`U+2029` split mid-JSON and dump raw JSON fragments into chat deltas. | [router.ts](../packages/native-host/src/router.ts#L124-L129), [process.ts](../packages/native-host/src/process.ts#L76-L80) |
| **11** | **Disk thrashing on `session` events** | `SessionStore.upsert()` runs sync `readFileSync` + `writeFileSync` + `renameSync` on *every* incoming `session` event (emitted on nearly every Claude NDJSON line!). | Severe event-loop stalls and Windows `EPERM`/`EBUSY` atomic rename collisions under concurrent streaming. | [sessions.ts](../packages/native-host/src/sessions.ts#L46-L93), [router.ts](../packages/native-host/src/router.ts#L370-L380) |
| **12** | **Framing overflow (>1 MB), O(N²) decode & HoL blocking** | `splitOutboundMessage()` slices `serialized` by `0.75 * 768 KB` JS chars (splitting UTF-16 surrogates), then `encodeFrame(ChunkEnvelope)` **re-escapes** quotes/backslashes (`"` → `\"`, `\` → `\\`), expanding frames past Chrome's 1 MB hard cap; `NativeFrameDecoder` runs `Buffer.concat` on every chunk (O(N²)); `writeNativeMessage()` has no backpressure or stream fairness. | Multi-byte UTF-8 or heavily escaped JSON chunks exceed 1 MB and crash `nativePort` for *all* tabs; multi-MB `skills.sync` causes O(N²) GC pauses; one large tool output Head-of-Line blocks concurrent token streams; `content.ts` copies full payloads via `JSON.stringify(payload).length`. | [protocol.ts](../packages/native-host/src/protocol.ts#L15-L75), [content.ts](../packages/extension/src/content.ts#L67-L73) |
| **13** | **Windows CLI arg limit** | Prompts are passed as positional/flag CLI `args` rather than `stdin`. | Prompts over ~32 KB fail `CreateProcess` (`ENAMETOOLONG`) on Windows even though `MAX_PROMPT_BYTES` is `256 KiB`. | [claude.ts](../packages/native-host/src/runtime/claude.ts#L134), [codex.ts](../packages/native-host/src/runtime/codex.ts#L45) |
| **14** | **No scheduler or workspace write lock** | `maxConcurrentRuns` defaults to `2`, rejecting bursts immediately; no per-agent cap or overlapping directory / `.git` write lock. | Bursts fail with `CONCURRENCY_LIMIT` instead of queueing; concurrent mutating runs in `/repo` and `/repo/sub` clobber files and `.git/index.lock`. | [security.ts](../packages/native-host/src/security.ts#L47-L50), [router.ts](../packages/native-host/src/router.ts#L294-L303) |

---

## 3. Architecture Evaluation & 2026 CLI Protocol Matrix

### Option Comparison Matrix

| Criterion | Option A: Enhanced One-Shot | **Option B: Single-Host Mux + Warm Pool *(Chosen)*** | Option C: Localhost Daemon (`127.0.0.1`) | Option D: One Host Process per Tab/Run |
| --- | --- | --- | --- | --- |
| **Follow-up turn latency** | Slow (`0.5–4s+` CLI cold start) | **Fast (`< 50ms` dispatch to warm worker)** | Fast | Slow (host + CLI cold start) |
| **Turn-1 latency w/ `session.warm`** | Slow | **Near-0ms perceived (booted while user types)** | Near-0ms | Slow |
| **True concurrent sessions** | Yes (spawned per turn) | **Yes (coordinated global + per-agent caps + fair pipe)** | Yes | Uncoordinated across processes |
| **Zero open ports / zero daemon** | Yes | **Yes** | **No** (breaks security/UX model) | Yes |
| **Ephemeral ACP `mcpServers`, live steering & permissions** | No | **Yes** | Yes | No |
| **Idle RAM / CPU** | `0 MB` | **Bounded LRU + TTL, exits to `0 MB` when idle** | Always running | Multiplied per tab |
| **Lockfile / `sessions.json` safety** | Single writer | **Single writer** | Single writer | **Multi-process race risk** |
| **Implementation complexity** | Low | Moderate (phased & reversible) | High (auth, CORS, PNA, service) | Low-moderate |

### Verified 2026 CLI Persistent Protocol Capabilities Matrix

| Agent | Persistent / Multiplexed Mode | Native Multi-Session? | Verified Wire Protocol Quirks & Guardrails | Option B Tier |
| --- | --- | --- | --- | --- |
| **Claude Code (`claude`)** | `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` | No (`1` process = `1` session) | • Send user turns as content-block arrays.<br/>• Cancel mid-turn **without killing warm worker** via `control_request` `{ subtype: "interrupt" }` (`2s` tree-kill fallback).<br/>• Switch mode/model dynamically via `control_request` (`set_permission_mode` / `set_model`).<br/>• Guard `> 128 KiB` turn-2+ prompts against CLI `~146 KB` stdin truncation bug (`claude-code#58648`).<br/>• Ignore autonomous `result` lines with `origin.kind === "task-notification"`.<br/>• Pass ephemeral MCPs via `0600` temp file (`--mcp-config <file>`), never `ps`-visible inline JSON. | **Tier 2:** Warm per-session duplex `stream-json` worker (Phase 2) |
| **OpenAI Codex (`codex`)** | `codex app-server` (NDJSON JSON-RPC over `stdio`: `initialize` → `initialized` → `thread/start` / `thread/resume` → `turn/start`) | Yes (`threadId`/`turnId` tagged; internal cap ~6) | • **Omits `"jsonrpc": "2.0"` on the wire** (`jsonrpc-stdio.ts` must allow headerless frames).<br/>• Must send `initialized` notification immediately after `initialize` response.<br/>• Unlocks real-time `item/agentMessage/delta` & `item/reasoning/textDelta` streaming (absent in current `codex exec` parser!), `turn/interrupt`, and `turn/steer`.<br/>• Retry `-32001` busy errors with short backoff. | **Tier 2 → Tier 1:** Per-session warm `app-server` in Phase 2 Wave 2; shared per-`originKey` mux in Phase 3 |
| **GitHub Copilot (`copilot`)** | `copilot --acp --stdio` (ACP v1 JSON-RPC 2.0 over `stdio`) | Partial; safest `1` process/session | • Negotiate **`protocolVersion: 1`** explicitly (avoids ACP v2 Preview `state_update` lifecycle break).<br/>• Prefer `session/resume` over `session/load` (mute `session/update` replay if falling back to `session/load`).<br/>• Inject `mcpServers` cleanly on `session/new`. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 1) |
| **Gemini CLI (`gemini`)** | `gemini --acp` (ACP v1 JSON-RPC 2.0 over `stdio`; probe `--experimental-acp` fallback) | Partial; safest `1` process/session | • Same ACP v1 contract; verify `agentCapabilities.mcpCapabilities.http` before passing HTTP MCP servers; omit `type: "stdio"` on ACP v1 stdio MCP entries. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 1) |
| **OpenCode (`opencode`)** | `opencode acp` (ACP v1 JSON-RPC 2.0 over `stdio`; auto-exits on EOF — *avoid `opencode serve` to stay port-free*) | Yes (locally inside ACP) | • Same ACP v1 contract; safest `1` process/session for strict workspace & crash isolation. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 1) |
| **Cursor (`cursor-agent`)** | `cursor-agent acp` (ACP v1 over `stdio`) + `stream-json` one-shot fallback | Safest `1` process/session | • Version-keyed `--help` probe in `BinaryCache`; automatic downgrade to one-shot `--output-format stream-json --stream-partial-output`. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 2) |
| **Kiro (`kiro-cli`)** | `kiro-cli acp` (ACP v1 over `stdio`) | **No** (singleton session model) | • Strictly `1` isolated warm ACP process per `sessionKey`. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 2) |
| **Grok Build (`grok`)** | `grok agent stdio` (ACP v1 over `stdio`, supports `--worktree`) | Safest `1` process/session | • Same ACP v1 contract; native `-w` worktree flag aligns with parallel write isolation. | **Tier 2:** Warm per-session ACP v1 worker (Phase 2 Wave 2) |
| **Antigravity (`agy`) / Custom** | No documented persistent `stdio` mode | No | • Non-blocking async one-shot with large-prompt `stdin` delivery where supported. | **Tier 3:** Async one-shot fallback |

---

## 4. Target Architecture & 6-Hop Low-Latency Pipeline

```mermaid
flowchart LR
  subgraph WebPage["Web App (Main World)"]
    SDK["@web-agent-link/client<br/>(optional rAF batching,<br/>warmSession, AbortSignal)"]
  end

  subgraph Browser["Browser Extension (MV3)"]
    CS["content.ts<br/>(MessageChannel fast-path,<br/>SW-disconnect recovery,<br/>per-req cancel tracking)"]
    BR["BridgeRouter (SW / Event Page)<br/>(compact hostReqId h_N,<br/>persistent HMAC originKey,<br/>idle grace + 25s warm keepalive,<br/>cancel-on-close & revoke)"]
    SDK -- "MessagePort (0 window fan-out)<br/>or postMessage fallback" --> CS --> BR
  end

  BR -- "1 multiplexed stdin/stdout pipe<br/>(0ms leading-edge + 16ms coalesced,<br/>2-lane fair DRR, <960KB escaped chunks)" --> Host["agentlink-host<br/>(main.ts + protocol.ts)"]

  subgraph HostCore["Native Host Core"]
    Router["NativeHostRouter"]
    Disc["BinaryCache<br/>(async execFile, parallel, TTL,<br/>capability probes)"]
    Sched["RunScheduler<br/>(global + per-agent caps,<br/>non-HoL FIFO queue,<br/>ancestry/git cwd write lock)"]
    Pool["WorkerPool<br/>(sessionKey = originKey__sessionId,<br/>LRU cap, idle TTL, fingerprint)"]
    Out["FairOutboundWriter<br/>(Lane 0 control + Lane 1 DRR,<br/>0ms/16ms coalescer, drain)"]
    Sess["SessionStore<br/>(sessionKey map, debounced atomic flush)"]
  end

  Host --> Router
  Router --> Disc
  Router --> Sched --> Pool
  Router --> Out --> Host
  Router --> Sess

  Pool --> W1["Warm Claude<br/>stream-json + control_request"]
  Pool --> W2["Warm ACP v1 Workers<br/>copilot / gemini / opencode<br/>cursor / kiro / grok"]
  Pool --> W3["Warm codex app-server<br/>(per-session P2 → shared P3)"]
  Pool --> W4["Async One-Shot Fallback<br/>agy / custom / legacy"]
```

### Low-Latency Strategy Across All 6 IPC Hops

When 4 concurrent local agents stream at `~100–120 tokens/sec` (`~450 events/sec` combined), naive per-token forwarding triggers `~1,350` cross-process/cross-world serializations per second. We optimize every hop without opening any network port:

1. **Hop 1 (`CLI stdout` → `Host Parser`):** Replace Node `readline` with a zero-regex `\n` (`0x0A`) `Buffer.indexOf` + `StringDecoder` scanner (`16 MiB` max-line guard) so valid NDJSON containing Unicode `U+2028`/`U+2029` never splits mid-line and GC pressure stays minimal.
2. **Hop 2 (`Host Coalescer`):** **Leading-Edge Immediate (`0ms` TTFT) + `16ms` Frame-Aligned Trailing Window.** When a stream has been quiet for `>= deltaCoalesceMs`, the very first `delta`/`thinking` token flushes in **`0ms`** (zero TTFT penalty). Subsequent burst tokens coalesce over a `16ms` (`60Hz`-aligned) window, flushing early at `16 KiB` or immediately before any structural event (`init`, `session`, `tool_use`, `tool_result`, `permission_request`, `result_meta`, `stderr`, `error`, `done`). Cuts burst IPC rate by `~85–92%`.
3. **Hop 3 (`Host stdout` → `Extension Native Messaging Pipe`):** **Two-Lane Priority + Deficit Round-Robin (`FairOutboundWriter`).**
   - *Lane 0 (Control Priority):* `ping`, `health`, `run.cancel` acks, `run_queued`, `run_started`, `permission_request`, and `done` (`< 4 KiB`) bypass bulk data queues.
   - *Lane 1 (Per-Stream Fair Round-Robin):* Active streams drain in round-robin `32 KiB` quanta so a `600 KiB` multi-chunk `tool_result` on Session A never stalls live tokens on Session B. (`ChunkReassembler` already buffers chunks independently per request `id`.)
4. **Hop 4 (`MV3 Service Worker / Firefox Event Page`):**
   - Compact wire IDs (`h_1`, `h_2`, …) shrink every envelope header and avoid the 128-char ID limit.
   - While Chrome 105+ treats an open `connectNative` port as a strong SW keepalive, Firefox MV3 (`background.scripts` non-persistent Event Page) can suspend after ~30s of zero extension-API traffic. `BridgeRouter` runs a scoped `25s` internal `ping` **only** while `requestRoutes.size > 0` or during the bounded `hostIdleDisconnectMs` (`2 min`) warm window—stopping immediately afterward so both extension and host drop to `0%` CPU / `0 MB` RAM when idle.
5. **Hop 5 (`Content Script` ↔ `Web Page Main World`):** Upgrade `AgentLinkClient` ↔ `content.ts` with an automatic **`MessageChannel` (`MessagePort`)** handshake (`window.postMessage` transfers `port2` once on init, falling back to `window.postMessage` for legacy transports). Eliminates global `window` `'message'` broadcast storms across 20+ third-party page listeners (React DevTools, HMR, editors, analytics) and removes synchronous `JSON.stringify(payload).length` copies from `content.ts`.
6. **Hop 6 (`SDK` → `UI Framework`):** Optional `frameBatching?: 'raf' | 'none'` in `AgentLinkClient.streamChat()` coalesces rapid same-frame callbacks to `requestAnimationFrame` ticks for smooth multi-panel rendering, while `client.warmSession()` speculatively boots workers on agent/workspace selection or prompt focus.

### Warm Follow-Up Turn Lifecycle

```mermaid
sequenceDiagram
  participant Page as Web App (SDK)
  participant CS as content.ts (MessagePort)
  participant Ext as BridgeRouter (SW)
  participant Host as NativeHostRouter
  participant Sched as RunScheduler
  participant Pool as WorkerPool
  participant CLI as Warm CLI Worker

  Page->>CS: chat.stream (id="al_42", sessionId="s1")
  CS->>Ext: port.postMessage (tracks inFlight "al_42")
  Ext->>Host: chat.stream (id="h_9", originKey="o_8f3a...")
  Host->>Sched: acquire(sessionKey="o_8f3a...__s1", agentId, cwd, isMutating)
  Sched-->>Host: slot granted (or emit run_queued w/ runId)
  Host->>Pool: getOrCreate(sessionKey, fingerprint)
  Pool-->>Host: HIT warm worker (0ms spawn!)
  Host->>CLI: write NDJSON user turn / session/prompt / turn/start
  CLI-->>Host: stream token chunks
  Host-->>Ext: 0ms first token, then 16ms coalesced deltas (fair DRR)
  Ext-->>CS: un-namespaced events (id="al_42")
  CS-->>Page: MessagePort delivery (zero global window fan-out)
  CLI-->>Host: turn complete (result / stopReason / turn/completed)
  Host->>Sched: release(lease) -> wakes next eligible queued run
  Host->>Pool: markIdle(worker) (starts 5-min workerIdleTtlMs)
  Host-->>Ext: done + final ResponseEnvelope
  Note over Ext,Host: Pipe stays warm during hostIdleDisconnectMs (2 min)
```

---

## 5. Key Design Contracts & Configuration

### 5.1 Proposed `HostConfig` Additions (`~/.agentlink/config.json`)

All fields are optional and backward-compatible with safe defaults:

```json
{
  "allowedWorkspaces": ["/path/to/workspace"],
  "allowUnsafeModes": false,
  "allowStdioMcp": false,
  "maxConcurrentRuns": 4,
  "maxConcurrentPerAgent": 2,
  "maxQueuedRuns": 16,
  "maxWarmWorkers": 4,
  "workerIdleTtlMs": 300000,
  "runTimeoutMs": 300000,
  "hostIdleDisconnectMs": 120000,
  "enablePersistentWorkers": true,
  "enableAcpTransports": true,
  "enableCodexAppServer": true,
  "enableSharedCodexAppServer": false,
  "deltaCoalesceMs": 16,
  "sameCwdWritePolicy": "queue",
  "customAgents": []
}
```

| Field | Default | Bounds / Notes |
| --- | --- | --- |
| `maxConcurrentRuns` | `4` | Clamped to `1..16` (up from default `2`, max `8`). |
| `maxConcurrentPerAgent` | `2` | Clamped to `1..maxConcurrentRuns`. Prevents one slow CLI from starving others. |
| `maxQueuedRuns` | `16` | Clamped to `0..64`. `0` disables queueing (immediate `CONCURRENCY_LIMIT`). |
| `maxWarmWorkers` | `4` | Clamped to `0..16`. `0` disables warm reuse (forces async one-shot). |
| `workerIdleTtlMs` | `300000` (5 min) | Idle worker evicted and terminated cleanly after TTL. |
| `hostIdleDisconnectMs` | `120000` (2 min) | Extension `BridgeRouter` idle grace window before closing `nativePort`. |
| `deltaCoalesceMs` | `16` | Clamped to `0..100`. Leading-edge `0ms` flush + `16ms` trailing burst window (`0` disables batching). |
| `sameCwdWritePolicy` | `"queue"` | `"queue"` (serialize overlapping mutating runs on same path hierarchy / git root) or `"reject"`. |
| `enablePersistentWorkers` | `true` | Master toggle for warm bidirectional workers (`claude`, ACP, `codex`). |
| `enableAcpTransports` | `true` | Master toggle for ACP v1 JSON-RPC 2.0 workers. |
| `enableCodexAppServer` | `true` | Phase 2 Wave 2 toggle for per-session warm `codex app-server` (live deltas + `0ms` turn 2+). |
| `enableSharedCodexAppServer` | `false` | Phase 3 benchmark-gated opt-in for multi-thread shared `codex app-server` per `originKey`. |

### 5.2 Persistent HMAC `originKey`, Filesystem-Safe `sessionKey` & Cross-Origin Isolation

- **Persistent Unspoofable `originKey`:**
  - On first run, the extension background generates a 256-bit random `originSalt` stored in `chrome.storage.local` (already locked to `TRUSTED_CONTEXTS` via `chrome.storage.local.setAccessLevel`).
  - For any browser-verified sender `origin`, `BridgeRouter` computes `originKey = "o_" + HMAC_SHA256(originSalt, normalizedOrigin).slice(0, 16)` (`[a-z0-9_]`, 18 chars) and overwrites/strips any page-supplied `originKey`.
  - **Why persistent HMAC (not per-SW random):** Survives MV3 Service Worker / Event Page restarts so `SessionStore` resume (`sessions.json`) and warm workers remain addressable across idle pauses, while remaining opaque on disk and unspoofable by web pages.
- **Filesystem-Safe Unified `sessionKey`:**
  - `sessionKey = originKey ? `${originKey}__${safeSessionId}` : safeSessionId` (strictly `/^[a-zA-Z0-9_-]{1,128}$/` — **never** using `:` which is illegal in Windows directory names and rejected by `SkillManager`).
  - Applied uniformly across **`SessionStore`**, **`SkillManager` session dirs (`~/.agentlink/sessions/<sessionKey>/`)**, **`McpManager.sessionSpecs` & `lock.json` session entries**, **`RunScheduler.activeSessions`**, and **`WorkerPool`**.
  - Guarantees Origin B can **never** resume Origin A's `agentSessionId`, read its staged session skills/MCPs, or share its warm CLI process—while outbound events sent back to the page continue reporting the caller's clean `sessionId`.
- **Config Fingerprint & Dynamic In-Place Updates:**
  - A warm worker's fingerprint hashes: `agentId`, `resolved.executable` + `version`, realpath `cwd`, `allowUnsafeModes`, adapter structural flags (`systemPrompt`, `appendSystemPrompt`, `allowedTools`, `disallowedTools`, `settingSources`, `bare`, `addDirs`, `sandbox`, `agent`, `inlineSettings`, `inlineAgents`, `pluginDirs`, etc.), and SHA-256 of effective session MCP specs (`McpManager.getSessionSpecs(sessionKey)` + inline MCPs).
  - *Dynamic optimization:* On Claude `stream-json` workers, if **only** `permissionMode` or `model` changed between turns and the worker supports `control_request` (`set_permission_mode` / `set_model`), apply the update in-place without evicting the warm process; otherwise gracefully close the old worker and respawn with `--resume <agentSessionId>`.

### 5.3 Additive Protocol Changes (`@web-agent-link/protocol`)

All additions remain strictly backward-compatible with `protocol: "v1"`:

- **New `AgentStreamEvent` variant:**
  - `{ type: 'run_queued'; runId: string; sessionId: string; position: number; reason: 'global_limit' | 'agent_limit' | 'cwd_write_lock' }`
- **Extended `CancelRequest` (`run.cancel`):**
  - `{ runId?: string; requestId?: string }` (at least one required; allows `BridgeRouter` to cancel in-flight requests by host `requestId` even before `run_queued`/`run_started` returns).
- **Extended `HealthInfo`:**
  - `queuedRuns?: number; warmWorkers?: number; maxConcurrentRuns?: number; maxWarmWorkers?: number;`
- **New public request types (Phase 2):**
  - `session.warm` — pre-warm a worker for `{ agentId, cwd?, model?, sessionId?, permissionMode? }` → `{ warmed: boolean; sessionId: string; transport: 'stream-json' | 'acp' | 'app-server' | 'none' }`.
  - `session.close` — explicitly evict and terminate warm worker(s) & ephemeral session artifacts for `{ sessionId }`.
  - *(Forward-compatible Phase 2/3 hooks)* `run.steer` (`{ runId: string; prompt: string }`) and `run.permission` (extension-gated interactive reply for `{ runId: string; requestId: string; decision: 'allow' | 'deny' }`, completing the existing `permission_request` stream event).
- **New internal-only request type (`INTERNAL_ONLY_REQUEST_TYPES`, blocked from web pages by `BridgeRouter`):**
  - `origin.revoke` — `{ originKey: string }`: immediately cancels all active/queued runs, evicts all warm workers, and purges ephemeral in-memory session MCPs/skills for `originKey`.
- **Internal routing metadata on host-bound envelopes:**
  - `originKey?: string` injected exclusively by `BridgeRouter` (stripped if sent by a page; never echoed back to the page).
- **Optional `agents.list` payload:**
  - `{ refresh?: boolean }` to bypass `BinaryCache` TTL on explicit user refresh.
- **Content-script ↔ SDK `MessageChannel` upgrade:**
  - `{ channel: 'agentlink.v1', protocol: 'v1', direction: 'port-init' }` with transferred `MessagePort` (`event.ports[0]`); seamlessly falls back to `window.postMessage` when no port handshake occurs.

---

## 6. Phased Implementation Plan

Each phase is independently testable, mergeable, and leaves the entire monorepo green if paused between phases.

---

### Phase 0 — Concurrency, Isolation & Framing Bugfixes + Non-Blocking I/O

**Goal:** Eliminate every correctness, cross-origin isolation, framing, and event-loop blocking bug in existing host/extension/client code before changing the process execution model.

#### Changes
1. **Fix adapter binary resolution (`cursor`, `kiro`, custom agents)**
   - [packages/native-host/src/runtime/types.ts](../packages/native-host/src/runtime/types.ts): add `readonly command: string` to `AgentAdapter`.
   - [packages/native-host/src/runtime/adapters.ts](../packages/native-host/src/runtime/adapters.ts): expose `command: spec.command` on built-in and custom adapters.
   - [packages/native-host/src/router.ts](../packages/native-host/src/router.ts#L322): resolve `adapter.command` instead of `adapter.id`.
2. **Async, cached, parallel binary discovery & non-blocking host I/O**
   - [packages/native-host/src/runtime/resolve-bin.ts](../packages/native-host/src/runtime/resolve-bin.ts):
     - Add `findExecutableOnPathAsync()`, `resolveAgentExecutableAsync()`, and `probeVersionAsync()` via `execFile` (`shell: false`, `windowsHide: true`, bounded timeouts).
     - Add `BinaryCache` (`60s` positive TTL, `15s` negative TTL, `refresh: true` bypass, and in-flight promise deduplication). Keep sync functions exported for backwards compatibility.
   - [packages/native-host/src/router.ts](../packages/native-host/src/router.ts#L162-L170): run `agents.list` probes concurrently via `Promise.allSettled`; reserve `activeSessions` / concurrency slot **synchronously before any `await`** (releasing in `finally` on early error) to prevent async check-then-act races.
   - [packages/native-host/src/keystore.ts](../packages/native-host/src/keystore.ts): replace `execFileSync` in `MacOsKeychainProtector`, `LinuxSecretServiceProtector`, and `commandExists` probe caching with async `execFile` so `vault.wrapKey`/`unwrapKey` never stalls concurrent streams.
   - [packages/native-host/src/logger.ts](../packages/native-host/src/logger.ts): switch `RotatingLogger` disk writes to a serialized async write queue/stream (eliminating per-line sync `statSync` + `appendFileSync`).
   - [packages/native-host/src/security.ts](../packages/native-host/src/security.ts): add `resolveAllowedWorkspaceAsync()` with a short `15s` realpath cache (invalidated on error) to avoid repeated sync Windows/OneDrive metadata stalls.
3. **Cross-origin `originKey` + filesystem-safe `sessionKey` isolation & ephemeral MCP/skill wiring**
   - [packages/extension/src/background.ts](../packages/extension/src/background.ts) & [bridge-router.ts](../packages/extension/src/core/bridge-router.ts): manage persistent `originSalt` in `chrome.storage.local`, compute `originKey = "o_" + hmacSha256(salt, origin).slice(0, 16)`, strip any page-supplied `originKey`, and attach verified `originKey` to host-bound requests.
   - [packages/native-host/src/router.ts](../packages/native-host/src/router.ts), [sessions.ts](../packages/native-host/src/sessions.ts), [skills.ts](../packages/native-host/src/skills.ts), [mcp.ts](../packages/native-host/src/mcp.ts):
     - Derive `sessionKey = originKey ? `${originKey}__${sessionId}` : sessionId` (`/^[a-zA-Z0-9_-]{1,128}$/`).
     - Scope `SessionStore`, `SkillManager` session temp dirs (`~/.agentlink/sessions/<sessionKey>/`), `McpManager.sessionSpecs`, and `LockedMcpRecord.sessionKey` strictly by `sessionKey` (fixing `McpManager.clearSession()` so it only removes that session's lock entries).
     - Wire `McpManager.getSessionSpecs(sessionKey)` and staged session skills into non-ACP runs: write ephemeral MCP configs (`session` scope + `inlineMcpConfig`) to `~/.agentlink/sessions/<sessionKey>/mcp.json` with mode `0o600` and pass `--mcp-config <filePath>` to `claude` (and file/safe config to `copilot`), eliminating secret exposure in `ps` / `argv`.
4. **In-memory debounced `SessionStore` & `cancelAll()` fix**
   - [packages/native-host/src/sessions.ts](../packages/native-host/src/sessions.ts): load `Map<string, PersistedSessionRecord>` once on startup; skip disk flushes in `upsert()` when substantive fields (`agentId`, `agentSessionId`, `cwd`, `skillIds`, `mcpNames`) haven't changed; debounce dirty flushes (`~150ms`) through a serialized async writer with atomic temp-rename and 3-attempt backoff on Windows `EPERM`/`EBUSY`; expose `flush()` called on `stdin` EOF / `SIGTERM` / `SIGINT`.
   - [packages/native-host/src/router.ts](../packages/native-host/src/router.ts#L124-L129): `cancelAll()` clears both `activeRuns` and `activeSessions`.
5. **Fix live partial-delta duplication & `\n`-only NDJSON line scanning**
   - [packages/native-host/src/runtime/claude.ts](../packages/native-host/src/runtime/claude.ts), [copilot.ts](../packages/native-host/src/runtime/copilot.ts), [cursor.ts](../packages/native-host/src/runtime/cursor.ts): track per-turn/per-message partial delta emission (`sawStreamText`, `sawStreamThinking`, `sawMessageDelta`) and suppress duplicate full-message text/thinking emission on `assistant` / `assistant.message` when partial deltas were already streamed (preserving `<synthetic>` error and non-partial fallback emission).
   - [packages/native-host/src/process.ts](../packages/native-host/src/process.ts): replace `readline.createInterface` with a `\n`-only (`0x0A`, trimming optional `\r`) `Buffer.indexOf` + `StringDecoder` line reader (`16 MiB` max-line guard) so `U+2028`/`U+2029` inside JSON strings never corrupts NDJSON parsing.
6. **Fix extension ID collisions, SW-disconnect infinite hang, tab-close & `revokeOrigin` leaks**
   - [packages/extension/src/content.ts](../packages/extension/src/content.ts):
     - Track `activeRunsByReqId = new Map<string, string>()` (captured on `run_queued` or `run_started`, deleted only for `msg.id` on `done` / final `ResponseEnvelope`) so parallel runs in one tab never wipe each other's `beforeunload` cancellation.
     - Track `inFlightReqIds = new Set<string>()` and emit `DISCONNECTED` `ResponseEnvelope`s to `window` on `port.onDisconnect` so `AgentLinkClient.streamChat()` rejects cleanly instead of hanging forever if the MV3 SW terminates.
     - Replace `JSON.stringify(payload).length` with a zero-allocation byte estimator.
   - [packages/extension/src/core/bridge-router.ts](../packages/extension/src/core/bridge-router.ts):
     - Map `(port, pageReqId)` ↔ compact monotonic `hostReqId` (`h_1`, `h_2`, … `<= 16` chars), restoring `pageReqId` on all outbound events, responses, `onDisconnect`, and `revokeOrigin`.
     - In `unregisterPort()`, send `run.cancel` (`{ runId }` if known, else `{ requestId: hostReqId }`) to the native host for every in-flight `chat.stream` on that port.
     - In `revokeOrigin()`, send internal `origin.revoke` (`{ originKey }`) to the host so Origin A's running processes are killed immediately even when Origin B keeps `nativePort` open.
7. **Escape-safe `< 1 MB` outbound chunking, O(1) amortized `NativeFrameDecoder` & large prompt `stdin`**
   - [packages/native-host/src/protocol.ts](../packages/native-host/src/protocol.ts):
     - Refactor `NativeFrameDecoder` to accumulate `Buffer[]` chunks + `totalBytes`, concatenating once per complete frame (eliminating O(N²) copies) and detaching small leftover tails from multi-MB parent `ArrayBuffer`s.
     - Fix `splitOutboundMessage()` to slice strictly on Unicode code-point boundaries **and** account for outer `ChunkEnvelope` JSON re-escaping (`\"`, `\\`, `\uXXXX`) so `encodeFrame(chunkEnvelope).byteLength` is guaranteed `<= 960_000` bytes (`< 1 MiB` Chromium limit).
     - Add backpressure-aware `NativeOutboundWriter` awaiting `'drain'` when `stream.write()` returns `false`.
   - Route large prompts (or all prompts on stdin-capable CLIs like `claude` and `codex exec -`) via `stdinText` instead of CLI `args`, supporting full `256 KiB` prompts on Windows without `CreateProcess` `ENAMETOOLONG` failures.

#### Verification Gate (Phase 0)
- Unit test: `cursor`, `kiro`, and custom agent (`command !== id`) succeed in `chat.stream`.
- Unit test: slow mock binary probe / keystore call does **not** delay concurrent `ping` or active stream events; `agents.list` runs all probes in parallel.
- Unit test: real Claude (`stream_event` + `assistant` + `result`) and Copilot (`assistant.message_delta` + `assistant.message`) transcripts emit text **exactly once**, while `<synthetic>` refusal `assistant` lines still surface; NDJSON lines containing raw `U+2028`/`U+2029` parse without splitting.
- Security/isolation test: Origin A and Origin B both using `sessionId: "shared"` get distinct `sessionKey`s, cannot read/resume each other's `agentSessionId` or session MCPs/skills, `--mcp-config` passes a `0600` temp file path (zero secrets in `args`), and `revokeOrigin(OriginA)` kills Origin A's active run while Origin B continues streaming uninterrupted.
- Framing test: `1.5 MiB` payload full of CJK, emoji surrogate pairs, and deeply nested quotes/backslashes produces `encodeFrame()` chunks strictly `< 960 KiB` and reassembles byte-identically; `16 MiB` inbound frame decodes without O(N²) reallocations.
- Extension/client test: two tabs with identical `128`-char request IDs never collide or fail `isRequestEnvelope`; SW `port.onDisconnect` mid-stream rejects `AgentLinkClient.streamChat()` with `DISCONNECTED` instead of hanging; overlapping runs in one tab cancel only remaining active runs on `beforeunload`.
- All existing monorepo tests remain green (`npm run validate`).

---

### Phase 1 — `RunScheduler`, `0ms`/`16ms` Fair Multiplexing, `MessageChannel` & Warm Host Pipe

**Goal:** Smooth out multi-agent bursts, prevent overlapping workspace/git corruption, eliminate IPC Head-of-Line blocking and `window.postMessage` overhead, and keep `agentlink-host` warm across turns on both Chrome and Firefox MV3.

#### Changes
1. **New `packages/native-host/src/scheduler.ts` (`RunScheduler`)**
   - Tracks:
     - `activeGlobal` (`maxConcurrentRuns`, default `4`).
     - `activeByAgent`: `Map<string, number>` (`maxConcurrentPerAgent`, default `2`).
     - `activeSessions`: `Set<string>` (keyed by `sessionKey`; rejects overlapping turns on the exact same session).
     - `activeWriteLocks`: list of normalized realpath `cwd`s (plus enclosing `.git` root when inside a Git repository; lowercased on Windows). Acquired whenever `adapter.isMutating(req, config)` is `true` (covering `workspace-write`, `default`, and mutating overrides like `claude.permissionModeOverride: 'acceptEdits'`, `codex.sandboxMode: 'workspace-write'`, `gemini.approvalMode: 'auto_edit'`). Strict `read-only` / `plan` runs execute in parallel without write locks.
     - Overlap check: two write locks conflict if their `.git` roots match or `isPathInsideRoot(a, b) || isPathInsideRoot(b, a)` (blocking `/repo` + `/repo/packages/client` clobbering).
     - `queue`: bounded FIFO list (`maxQueuedRuns`, default `16`).
   - Non-HoL wakeup: when a lease releases, scan `queue` in FIFO order and wake *all* eligible jobs whose own agent cap and write-lock targets are free (so a blocked write job for Repo A doesn't block a queued read-only or Repo B job behind it!).
   - Cancel-while-queued: `cancel(runId | requestId)` removes the queued job immediately, emits `USER_CANCELLED` + `done`, and re-indexes remaining positions; `cancelByOrigin(originKey)` drains all queued/running jobs for a revoked origin.
2. **Leading-edge `0ms` + `16ms` trailing delta coalescer & Two-Lane Fair `NativeOutboundWriter`**
   - New `packages/native-host/src/coalescer.ts`:
     - Per-`hostReqId`, flush the first `delta`/`thinking` token **immediately (`0ms`)** when idle, then coalesce burst tokens over `deltaCoalesceMs` (`16ms` default, `16 KiB` early-flush threshold).
     - Flush buffered text synchronously before any structural event (`init`, `session`, `tool_use`, `tool_result`, `permission_request`, `result_meta`, `stderr`, `error`, `done`) and before final `ResponseEnvelope`.
   - Upgrade `NativeOutboundWriter` in [packages/native-host/src/protocol.ts](../packages/native-host/src/protocol.ts):
     - **Lane 0 (Control):** `ping`, `health`, `run.cancel`, `run_queued`, `run_started`, `permission_request`, `done`, and short RPC responses drain first.
     - **Lane 1 (Stream DRR):** Round-robin `32 KiB` quantum across active `hostReqId` queues so multi-chunk responses never starve sibling token streams.
3. **Warm host grace period + scoped Firefox MV3 Event Page keepalive**
   - [packages/extension/src/core/bridge-router.ts](../packages/extension/src/core/bridge-router.ts):
     - Hold `nativePort` open for `hostIdleDisconnectMs` (`120_000ms` default) after active routes/waiters reach `0`; cancel timer immediately when a new request arrives.
     - Run a `25_000ms` internal `ping` keepalive **strictly while `requestRoutes.size > 0` or while the `hostIdleDisconnectMs` warm timer is active** (preventing Firefox MV3's 30s Event Page suspension from dropping warm ports, while stopping completely once `hostIdleDisconnectMs` expires so idle CPU/RAM still drops to `0`).
     - Expose `dispose()` clearing all timers cleanly for unit tests and shutdown.
   - [packages/native-host/src/main.ts](../packages/native-host/src/main.ts): guard optional `AGENTLINK_IDLE_EXIT_MS` with `router.activeRunCount === 0 && router.queuedRunCount === 0`.
4. **Client & Content-Script `MessageChannel` fast-path + queued cancellation**
   - [packages/client/src/index.ts](../packages/client/src/index.ts) & [packages/extension/src/content.ts](../packages/extension/src/content.ts):
     - Establish a dedicated `MessageChannel` (`port-init` handshake over `window.postMessage`, transferring `port2` to `content.ts`; automatic fallback to `window.postMessage` in mock/legacy environments).
     - Add optional `frameBatching?: 'raf' | 'none'` to `StreamChatOptions` in `AgentLinkClient`.
     - Capture `runId` on **both** `run_queued` and `run_started` so `AbortController.abort()` cancels queued runs immediately.

#### Verification Gate (Phase 1)
- Scheduler tests: global cap, per-agent cap, non-HoL wakeup across independent repos/agents, parent/child path (`/repo` vs `/repo/sub`) & `default`/override write-lock serialization, parallel `read-only` allowed, queue overflow `CONCURRENCY_LIMIT`, cancel-while-queued via `AbortSignal` and tab close.
- Coalescer & fairness tests: first token emits in `0ms` (zero timer wait), 100 rapid burst deltas coalesce cleanly while preserving strict ordering before `tool_use`/`done`, and a `1.2 MiB` chunked payload on Stream A interleaves fairly with Stream B deltas and `ping` responses.
- `BridgeRouter` & `MessageChannel` tests (fake timers): `nativePort` stays alive across turns within `hostIdleDisconnectMs`, fires scoped `25s` keepalive pings only while active/warm, disconnects cleanly at expiry, and `MessagePort` transport delivers stream events with zero subsequent `window` `'message'` dispatches.
- `npm run validate` passes across all workspaces.

---

### Phase 2 — Persistent `WorkerPool`, Claude Duplex `stream-json`, ACP v1 & Per-Session `codex app-server`

**Goal:** Eliminate CLI cold starts on Turn 2+ (and Turn 1 via `session.warm`), enable live token streaming on Codex, wire ephemeral ACP `mcpServers` end-to-end, and keep workers alive even across mid-turn cancellations.

#### Changes
1. **Persistent duplex process runner**
   - [packages/native-host/src/process.ts](../packages/native-host/src/process.ts):
     - Add `spawnPersistentProcess(spec)` returning `{ pid, writeLine(line): Promise<void>, closeStdin(), kill(), onStdoutLine, onStderrLine, exited }` with `shell: false`, `windowsHide: true`, POSIX process group, `'drain'` backpressure on `stdin`, `\n`-only `Buffer.indexOf` line framing, and graceful teardown (`closeStdin()` → `1.5s` grace → `killProcessTree()`).
2. **New `packages/native-host/src/runtime/worker-pool.ts` (`WorkerPool`)**
   - Keyed by `sessionKey` (`${originKey}__${sessionId}`) storing `originKey`, `fingerprint`, `agentId`, `state` (`'starting' | 'idle' | 'busy' | 'closing' | 'dead'`), `lastUsedAt`, `idleTimer`, `turnCount`, `agentSessionId`, and `transport` (`executeTurn`, `cancelTurn`, optional `updateConfig`, optional `steer`, `close`).
   - **Hit path:** matching `fingerprint` + `'idle'` → mark `'busy'`, dispatch turn in `0ms`. If only dynamic fields (`permissionMode`/`model`) changed and `transport.updateConfig` succeeds, reuse in-place!
   - **Recycle path:** structural `fingerprint` mismatch → gracefully close old worker → spawn replacement carrying `agentSessionId`.
   - **LRU & TTL eviction:** evict oldest `'idle'` worker when pool reaches `maxWarmWorkers` (never evict `'busy'` workers; overflow runs fall back to ephemeral one-shot); `workerIdleTtlMs` (`5 min`) evicts idle workers and cleans temporary `mcp.json` files.
   - **Crash resilience:** if a warm worker dies mid-turn *before* emitting any `delta`/`tool_use`, automatically retry once with a fresh resumed worker/one-shot; if mid-output, surface clean error + evict.
   - **Revocation & shutdown:** `evictByOrigin(originKey)`, `closeSession(sessionKey)`, and `closeAll()` wired into `origin.revoke`, `session.close`, `cancelAll()`, and host exit.
3. **New zero-dependency `packages/native-host/src/runtime/jsonrpc-stdio.ts`**
   - ~200 LOC NDJSON JSON-RPC transport over `spawnPersistentProcess()` (zero npm dependencies added).
   - Supports **both** standard JSON-RPC 2.0 (`"jsonrpc": "2.0"`) for ACP **and** headerless JSON-RPC (`omitJsonRpcHeader: true`, tolerant inbound parser) for `codex app-server`.
   - Monotonic request IDs, per-call timeouts, `notify()`, bidirectional server-to-client `onRequest` handler (for permissions/approvals), `onNotification`, `-32001` busy backoff helper, and deterministic pending-promise rejection on process exit.
4. **Claude duplex `stream-json` worker transport** ([packages/native-host/src/runtime/claude.ts](../packages/native-host/src/runtime/claude.ts))
   - Launch args: `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --permission-mode <perm> ...` (with `--mcp-config <0600-temp-file>` when session/inline MCPs exist).
   - Per-turn stdin frame: `{"type":"user","message":{"role":"user","content":[{"type":"text","text":prompt}]}}`.
   - **>128 KiB Turn-2+ Stdin Guard:** if `turnCount >= 1` and `Buffer.byteLength(prompt, 'utf8') > 128 * 1024`, recycle worker cleanly with `--resume <agentSessionId>` to avoid Claude CLI's `~146 KB` multi-turn stdin truncation bug (`claude-code#58648`).
   - **Stray background-turn filter:** ignore `type: "result"` frames carrying `origin?.kind === 'task-notification'` when awaiting user turn completion.
   - **Non-destructive cancellation:** send `{"type":"control_request","request_id":"int_...","request":{"subtype":"interrupt"}}`; when Claude responds and emits terminal `result`, **keep the warm worker alive in `'idle'` state**! Fall back to `killProcessTree()` + eviction only if turn does not stop within `2s`.
   - **Permission & dynamic config channel:** handle `control_request` (`subtype: "can_use_tool"`) via `PermissionBroker` (safe policy auto-allow/deny in Phase 2, emitting `permission_request` hook) and use `set_permission_mode` / `set_model` for zero-respawn mode switches.
   - Version-keyed `--help` capability check in `BinaryCache` with transparent fallback to Phase 0 one-shot.
5. **ACP v1 worker transport (`packages/native-host/src/runtime/acp.ts` & `src/mcp.ts`)**
   - Explicitly request **`protocolVersion: 1`** in `initialize` (`clientInfo`, `clientCapabilities: {}`) and inspect returned `agentCapabilities`.
   - Fix `buildAcpMcpServersPayload()` in [packages/native-host/src/mcp.ts](../packages/native-host/src/mcp.ts):
     - ACP v1 `stdio` entries omit `type` (`{ name, command: absPath, args, env }`); `http`/`sse` entries include `type` and are filtered/validated against `agentCapabilities.mcpCapabilities?.http` / `.sse`.
     - Always pass `mcpServers: [...]` (default `[]`) on `session/new`, `session/resume`, and `session/load`.
   - **Resume without history replay flood:** when `agentSessionId` exists, prefer **`session/resume`** if `agentCapabilities.sessionCapabilities?.resume` is advertised; fall back to `session/load` (when `loadSession === true`) **with `session/update` forwarding muted until `session/load` resolves** so historical turns are never re-emitted as fake live `delta`s!
   - Drive turns via `session/prompt`, map `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`) to `AgentStreamEvent`, cancel gracefully via `session/cancel` notification (+ `2s` tree-kill fallback if unresponsive), and answer `session/request_permission` via `PermissionBroker`.
   - **Wave 1 rollout:** `copilot --acp --stdio`, `gemini --acp` (with `--experimental-acp` probe fallback), `opencode acp`.
   - **Wave 2 rollout:** `cursor-agent acp`, `kiro-cli acp` (strictly `1` process/session), `grok agent stdio`.
6. **Per-session warm `codex app-server` worker (Phase 2 Wave 2, `enableCodexAppServer: true`)**
   - New `packages/native-host/src/runtime/codex-app-server.ts` (1 process per warm `sessionKey` in Phase 2):
     - Handshake: `initialize` (`experimentalApi: false`) → `initialized` notification → `thread/start` (or `thread/resume` with stored `agentSessionId`).
     - Turn execution: `turn/start` streaming **live `item/agentMessage/delta` → `delta`**, **`item/reasoning/textDelta` → `thinking`**, `item/started` → `tool_use`, `item/completed` → `tool_result`, and `turn/completed` → `result_meta` + turn completion.
     - Graceful cancel via `turn/interrupt` (keeping the warm `app-server` alive!) and server approval handling (`execCommandApproval` / `applyPatchApproval`) via `PermissionBroker`.
     - Automatic fallback to `codex exec` one-shot if `app-server` subcommand is absent on an older `codex` binary.
7. **Speculative pre-warming (`session.warm`), `session.close` & `WorkerTransport` steering hook**
   - Wire `session.warm` and `session.close` in `NativeHostRouter` and expose `client.warmSession()` / `client.closeSession()` in `@web-agent-link/client` (recommended UI pattern: trigger `warmSession` on agent/workspace dropdown selection or prompt input focus to drop Turn-1 startup latency toward `~0ms`).
   - Include optional `steer?(prompt: string): Promise<boolean>` on `WorkerTransport` (backed by Claude mid-turn NDJSON write and Codex `turn/steer`) so `run.steer` can be exposed cleanly without transport redesign.

#### Verification Gate (Phase 2)
- Mock persistent Claude test: 3 sequential turns run with `spawnCount === 1`; mid-turn `run.cancel` sends `control_request` `interrupt` and **reuses the same PID on Turn 4**; `origin.kind === "task-notification"` stray result does not prematurely end a turn; `> 128 KiB` turn-2 prompt recycles safely with `--resume`.
- Mock ACP v1 server test: verifies `protocolVersion: 1` `initialize` → `session/new` (`mcpServers` schema compliance + ephemeral HTTP MCP with zero disk config edits) → `session/resume` vs muted `session/load` (zero duplicate history deltas!) → `session/prompt` → `session/cancel`.
- Mock `codex app-server` test: headerless JSON-RPC handshake (`initialize` + `initialized`), live `item/agentMessage/delta` streaming, `turn/interrupt` keeping server warm for Turn 2, and `-32001` busy retry.
- `WorkerPool` tests: LRU idle eviction, busy protection, 5-min idle TTL + temp `mcp.json` cleanup, dynamic in-place config update vs fingerprint recycle, pre-delta crash auto-retry, and `evictByOrigin` on `revokeOrigin`.
- Live smoke tests against locally installed CLIs (`claude`, `codex`, `copilot`, `gemini`, plus any others installed) + standalone bundle size/health check (`npm run bundle:standalone -w @web-agent-link/native-host` & `--doctor`).

---

### Phase 3 — Shared Multi-Thread `codex app-server` & Optional Git Worktree Concurrency

**Goal:** Reduce memory footprint under heavy multi-session Codex fan-out and unlock optional true parallel `workspace-write` runs in Git repositories.

> Both features are opt-in (`enableSharedCodexAppServer: false` by default; `isolateWorktree?: boolean` opt-in) and gated on benchmark wins over Phase 2 per-session workers.

#### Changes
1. **Shared per-`originKey` `codex app-server` multiplexer**
   - Extend `packages/native-host/src/runtime/codex-app-server.ts` so multiple concurrent sessions from the **same `originKey`** can multiplex independent `threadId`s over one `codex app-server` process (strictly isolated across different `originKey`s).
   - Demultiplex notifications (`item/*`, `turn/*`, approvals) by `(threadId, turnId)` to each active run's stream sink; cap concurrent in-flight threads per server at `4` (spilling overflow to a second server or `RunScheduler` queue).
2. **Optional Git Worktree Isolation for Parallel Writes (`isolateWorktree?: boolean` evaluation)**
   - For multi-agent fan-out workflows ("run Claude, Codex, and Gemini in parallel to propose 3 implementations on the same repo"), evaluate host-managed ephemeral git worktrees (`~/.agentlink/worktrees/<sessionKey>` via `git worktree add --detach` or native `grok -w`), giving each session an isolated realpath `cwd` so `RunScheduler` allows full parallel `workspace-write` execution with zero file or `.git/index.lock` contention, swept automatically by `sweepStaleSessionDirs()` and `session.close`.

#### Verification Gate (Phase 3)
- Multiplexed `codex app-server` test: 3 interleaved threads on 1 PID route every delta/tool event to the exact matching `sessionId`, `turn/interrupt` on Thread A leaves Threads B & C untouched, and server crash fails/recovers active threads cleanly.
- Live benchmark vs Phase 2 per-session `codex app-server` measuring RSS, Turn-1/Turn-2 latency, and 4-thread throughput.

---

### Phase 4 — Observability, Diagnostics, Docs & End-to-End Benchmarks

**Goal:** Surface worker/scheduler telemetry cleanly and record reproducible latency, fairness, and memory benchmarks.

#### Changes
1. **Extend `--doctor` / `--doctor --json`** ([packages/native-host/src/doctor.ts](../packages/native-host/src/doctor.ts)):
   - Report per-CLI resolved executable, version, and probed transport mode (`persistent-stream-json`, `acp-v1`, `codex-app-server`, `one-shot`).
   - Print scheduler, coalescer, and pool configuration (`maxConcurrentRuns`, `maxConcurrentPerAgent`, `maxWarmWorkers`, `workerIdleTtlMs`, `hostIdleDisconnectMs`, `deltaCoalesceMs`, `sameCwdWritePolicy`).
2. **Redacted operational metrics in `RotatingLogger`** (zero prompts or secrets logged):
   - Cold-spawn vs warm-hit latency, TTFT, queue wait time, pipe drain backpressure count, and worker eviction reasons (`ttl`, `lru`, `fingerprint`, `crash`, `revoked`).
3. **Concurrency & latency benchmark suite** (`packages/native-host/scripts/bench-concurrency.ts`):
   - Measures Turn-1 cold vs `session.warm` vs Turn-2+ warm dispatch latency, 4-stream simultaneous token throughput, HoL fairness (`ping` / Stream B p99 latency while Stream A emits `1 MiB` tool outputs), event-loop lag during `agents.list`, and peak RSS.
4. **Docs & Extension Popup polish:**
   - Update [native-host.md](./native-host.md), [extension.md](./extension.md), [client-and-core.md](./client-and-core.md), and [SECURITY_MODEL.md](./SECURITY_MODEL.md).
   - Display active / queued / warm worker counts from `health` in the extension popup **Status** tab.

#### Verification Gate (Phase 4)
- Full `npm run validate` passes across all workspaces + standalone bundle `--doctor --json` verified.
- Benchmark report committed showing sub-50ms warm turn dispatch, `0ms` TTFT coalescer overhead, `< 10ms` p99 control-frame latency under heavy parallel streaming, and clean return to `0 MB` host RAM after `hostIdleDisconnectMs`.

---

## 7. Security & Reliability Guardrails Preserved

- **Zero open TCP ports, zero background daemon:** All host traffic remains strictly on the browser's `stdin`/`stdout` Native Messaging pipe; idle timers terminate warm workers and disconnect `nativePort` cleanly back to `0 MB` RAM.
- **Cryptographic cross-origin isolation:** `BridgeRouter` derives `originKey` from a `TRUSTED_CONTEXTS`-protected 256-bit HMAC salt and strips page-supplied values; `SessionStore`, `SkillManager` session dirs, `McpManager.sessionSpecs`, `RunScheduler`, `WorkerPool`, and `codex app-server` instances are strictly partitioned by `originKey`.
- **Zero secrets on CLI `argv` or logs:** Ephemeral MCP configs write to `0o600` session temp files (`--mcp-config <file>`) rather than `ps`-visible CLI arguments; `fingerprint` hashes use SHA-256; `RotatingLogger` and `SessionStore` store redacted metadata only.
- **No `shell: true` anywhere:** Persistent duplex processes, ACP workers, and `codex app-server` reuse `unwrapWindowsShim()` and `shell: false`.
- **Workspace & symlink jail:** Path containment (`realpath`) and `allowUnsafeModes` checks run before `session.warm`, `chat.stream`, `skills.sync`, and `mcp.register`.
- **Instant origin revocation:** Clicking **Revoke** immediately dispatches `origin.revoke`, killing active/queued runs, evicting warm CLI subprocesses, and purging ephemeral session secrets even if other origins remain active.

---

## 8. Risks, Mitigations & Rollback Strategy

| Risk | Mitigation |
| --- | --- |
| **CLI flag or ACP v1/v2 schema drift across versions** | Explicit `protocolVersion: 1` ACP negotiation; one-time version-keyed `--help` probe in `BinaryCache`; automatic downgrade to async one-shot if unsupported or handshake fails. |
| **Claude CLI `>146 KB` multi-turn stdin truncation or stray `task-notification` results** | Recycle Claude worker via `--resume` when Turn 2+ prompt exceeds `128 KiB`; ignore `result` events tagged with `origin.kind === "task-notification"`. |
| **ACP `session/load` replaying full history as duplicate deltas** | Prefer `session/resume` whenever advertised; mute `session/update` forwarding until `session/load` RPC resolves on v1 agents lacking `session/resume`. |
| **Firefox MV3 Event Page 30s idle suspension dropping warm `nativePort`** | Scoped `25s` internal `ping` active *only* during in-flight runs or the bounded `hostIdleDisconnectMs` (`2 min`) warm window; stops afterward so idle processes exit cleanly. |
| **Outer JSON re-escaping pushing chunk frames over Chrome's 1 MB cap** | Code-point-safe slicer accounting for JSON escape expansion so `encodeFrame(ChunkEnvelope)` is strictly `<= 960 KiB`. |
| **High RAM with multiple warm CLI workers** | Bounded `maxWarmWorkers: 4` LRU idle eviction + `5 min` `workerIdleTtlMs`; instant user rollback via `maxWarmWorkers: 0` or `enablePersistentWorkers: false` in `config.json`. |
| **Overlapping workspace / `.git/index.lock` corruption** | `RunScheduler` locks path ancestry + enclosing `.git` root for all effectively mutating runs (`workspace-write`, `default`, write overrides) while keeping `read-only` runs parallel. |
| **Zombie child/grandchild processes on crash or tab close** | `control_request` `interrupt` / `session/cancel` / `turn/interrupt` followed by bounded `killProcessTree()` (`taskkill /T /F` on Win32, negative-PID group `SIGTERM` → `SIGKILL` on POSIX); `BridgeRouter` cancels on port disconnect & origin revoke. |

---

## 9. Sign-Off Decisions Summary

1. **Default limits:** `maxConcurrentRuns: 4`, `maxConcurrentPerAgent: 2`, `maxQueuedRuns: 16`, `maxWarmWorkers: 4`, `workerIdleTtlMs: 300_000` (5 min), `hostIdleDisconnectMs: 120_000` (2 min), `deltaCoalesceMs: 16` (leading-edge `0ms` flush + `16ms` trailing window).
2. **JSON-RPC / ACP transport:** Zero-dependency internal `jsonrpc-stdio.ts` (~200 LOC, tolerant of headerless `codex app-server` frames) keeping the standalone bundle `~90–115 KB`.
3. **Same-`cwd` write policy:** Default `"queue"` checking effective adapter mutability and parent/child path + `.git` root overlap.
4. **Execution phasing:** Implement **Phase 0 → Phase 1 → Phase 2** sequentially with verification gates at every step (including per-session warm `codex app-server` in Phase 2 Wave 2), keeping **Phase 3 (shared multi-thread `codex app-server` & git worktree isolation)** benchmark-gated and opt-in.
5. **Cross-origin isolation:** Persistent `TRUSTED_CONTEXTS` HMAC `originKey` (`o_<16hex>`) + filesystem-safe `sessionKey` (`${originKey}__${sessionId}`) enforced across all host stores, schedulers, and worker pools.
