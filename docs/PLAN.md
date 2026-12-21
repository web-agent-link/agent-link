# AgentLink — Master Plan & Phased Execution Order

Reusable, zero-daemon bridge that lets **any remote-hosted web app** interact with coding/research agents installed on the user's own PC (`claude`, `codex`, `copilot`, `gemini`, `opencode`, or custom CLIs) — sending:

1. **Chat messages & streaming turns** (live context from the browser to the local agent)
2. **Agent skill bundles** (`SKILL.md` + `references/` + optional scripts or `.wasm` tools)
3. **MCP connection details** (`http`/`sse` endpoints and tightly gated `stdio` configs)

All prompts, workspace files, and agent traffic stay strictly between the user's browser and their own PC (plus whichever LLM provider their local CLI already uses). No server relay, no background daemon, no open localhost port.

---

## Architecture: Three Components

```mermaid
flowchart LR
    subgraph C1["1. Client SDK & Shared Core"]
        WebApp["Any Web App"]
        SDK["@web-agent-link/client"]
        Core["@web-agent-link/protocol +\n@web-agent-link/core-engine\n(TS v1 → core-wasm Phase 4)"]
    end

    subgraph C2["2. Browser Extension (MV3)"]
        CS["Content Script\n(postMessage relay)"]
        SW["Service Worker\n(consent + chunk reassembly)"]
        Popup["Popup & Approval UI"]
    end

    subgraph C3["3. Native Host (On-Demand)"]
        Host["agentlink-host\n(stdin/stdout binary)"]
        Engine["Skills / MCP / Sessions\n+ optional WASI Runner"]
        Agents["ACP + CLI Adapters\nclaude | codex | copilot |\ngemini | opencode | custom"]
    end

    WebApp --> SDK --> Core
    SDK --> CS --> SW
    Popup --> SW
    SW -- "connectNative\n(length-prefixed JSON)" --> Host
    Host --> Engine --> Agents
```

| Component | Packages | Detailed Task Spec |
| --- | --- | --- |
| **1. Client SDK & Shared Core** | `@web-agent-link/protocol`, `@web-agent-link/core-engine`, `@web-agent-link/client`, `core-wasm` (Phase 4) | [client-and-core.md](./client-and-core.md) |
| **2. Browser Extension** | `@web-agent-link/extension` (Chrome, Edge, Brave, Firefox; Safari wrapper in Phase 4) | [extension.md](./extension.md) |
| **3. Native Host & Installers** | `@web-agent-link/native-host`, `installers/`, `wasm-tools` (Phase 4) | [native-host.md](./native-host.md) |

### Key Design Decisions (Applies Across All Components)
- **Zero daemon:** Browser launches `agentlink-host` on demand over `stdin`/`stdout`; exits when idle (`0 MB` RAM, `0%` CPU).
- **No localhost port:** Zero CORS, zero Private Network Access prompts, zero `#pair=` tokens.
- **Friendly onboarding:** Double-click signed installer (`.exe`/`.msi`, `.dmg`/`.pkg`) with zero Node.js dependency; `npx`/`winget`/`brew` kept as an optional dev shortcut.
- **Zero-install fallback:** File System Access API (`showDirectoryPicker`) + `.zip` download + copy-prompt for users without the extension.
- **Security first:** Per-origin consent, `stdio` MCP blocked by default, zip-slip / `realpathSync` jail, quarantined scripts, SHA-256 tree digests (+ optional Ed25519 signatures), `shell: false`, redacted MCP listing.
- **Package scope:** `@web-agent-link/*` (working placeholder — easy to rename before publishing).

---

## Monorepo Layout

```text
agent-link/
├── docs/
│   ├── PLAN.md               # This file (architecture + master execution order)
│   ├── client-and-core.md    # Component 1 tasks
│   ├── extension.md          # Component 2 tasks
│   ├── native-host.md        # Component 3 tasks
│   ├── PUBLISHING_PLAN.md    # GitHub, docs, npm, extension stores & signed installers
│   └── quant-terminal-integration.md # Separate consumer integration (do at the end)
├── packages/
│   ├── protocol/             # Component 1
│   ├── core-engine/          # Component 1 (TS v1)
│   ├── core-wasm/            # Component 1 (Phase 4 Rust -> WASM)
│   ├── client/               # Component 1
│   ├── extension/            # Component 2
│   └── native-host/          # Component 3
├── installers/               # Component 3 (Phase 4)
└── examples/
    └── minimal-web/          # Standalone HTML/JS consumer demo
```

---

## Master Phased Execution Order

Tasks are listed in strict dependency order so each step builds directly on verified work from the previous step. Full implementation checklists live inside the linked component files.

### Phase 1 — Core Protocol, Minimal Extension & Live Chat MVP *(Completed & Verified)*

**Goal:** Send a prompt from a plain web page (`examples/minimal-web`) through the MV3 extension to a real local agent (`claude`, `codex`, `copilot`, or `gemini`) and stream back normalized events — with zero daemon and strict origin/security enforcement.

1. **[x] [Component 1]** Workspace & protocol foundation ([client-and-core.md §1](./client-and-core.md#1-phase-1--workspace-protocol--coreengine-mvp))
   - Monorepo workspaces (`protocol`, `core-engine`, `client`, `extension`, `native-host`, `minimal-web`) with topological `validate:phase1` script.
   - Canonical envelopes, chunk framing, stream events, error codes, runtime guards, and JSON Schemas (`packages/protocol/src/schemas.ts`).
   - `CoreEngine` interface + pure-TS baseline (`TsCoreEngine`).
2. **[x] [Component 3]** Native messaging framing & process core ([native-host.md §1](./native-host.md#1-phase-1--framing-process-core--chat-mvp))
   - 4-byte LE length-prefixed `stdin`/`stdout` framing (logs strictly to `stderr`), `< 768 KB` chunk splitter, request router, per-session execution lock, optional idle-exit timer.
   - Safe `shell: false` spawner, Windows `.exe`/`.ps1`/`.cmd` shim unwrapping, process-tree cancellation (`taskkill /T /F` / POSIX process group), `realpathSync` workspace jail.
   - Dev registration scripts (`register-dev.ts` / `unregister-dev.ts`) for Chrome, Edge, Brave, and Firefox.
3. **[x] [Component 3]** Agent adapters & live smoke tests ([native-host.md §2](./native-host.md#2-phase-1--agent-detection--runtime-adapters))
   - Direct CLI adapters verified against locally installed `claude` (`2.1.353`), `codex` (`0.169.0`), `copilot` (`1.0.112`), and `gemini` (`0.1.14`), plus `opencode` & `custom`.
   - Framing, chunking, workspace escape, shim unwrap, arg-builder, session lock, orphan-process kill, and spawned `stdin`/`stdout` E2E tests passing.
4. **[x] [Component 2]** MV3 Extension skeleton & relay ([extension.md §1](./extension.md#1-phase-1--mv3-skeleton-relay--per-origin-consent))
   - Chrome & Firefox MV3 builds (`esbuild`) with PNG icons, minimal permissions, `content.ts` relay (`event.source` / origin / size-cap / `beforeunload` cancel), `BridgeRouter` (multi-tab isolation, chunk reassembly, `HOST_MISSING`, Revoke force-close).
   - Standalone `consent.html` approval window + popup showing host status, detected local agents, and approved sites.
5. **[x] [Component 1]** Browser SDK & minimal web demo ([client-and-core.md §2](./client-and-core.md#2-phase-1--browser-sdk--minimal-demo))
   - `@web-agent-link/client` (`detect`, `requestConsent`, `health`, `listAgents`, `listWorkspaces`, `streamChat`, `cancelRun`, `onDisconnect`, `AbortController`).
   - `examples/minimal-web/` standalone HTML/JS demo.
6. **[x] Phase 1 Gate (End-to-End Verification)**
   - Automated: `npm run validate:phase1` — **31 / 31 tests passing** (build + typecheck + unit + E2E + orphan-process kill).
   - Manual browser E2E confirmed working in Chrome/Edge (`examples/minimal-web` → Extension → `agentlink-host` → live local agents).

*(Carried forward cleanly: `@agentclientprotocol/sdk` ACP transport pairs with Phase 2B ephemeral `mcpServers` injection; ESLint/formatting & Playwright content-script harness test remain optional polish items.)*

---

### Phase 2 — Skill Bundles, MCP Injection & Zero-Install Fallback *(Sequential Subphases)*

**Goal:** Safely validate, preview, approve, sync, and remove `SKILL.md` bundles and `McpServerSpec` configs across all 5 agents — built and validated **one component at a time** so every boundary is proven before the next layer consumes it.

#### Phase 2A — `CoreEngine` Skills & MCP Layer (`@web-agent-link/core-engine`) *(Completed & Verified)*
- **Spec:** [client-and-core.md §3](./client-and-core.md#3-phase-2--full-coreengine-skills--mcp)
- **Completed:**
  1. [x] Split `packages/core-engine/src/` cleanly into `skill.ts`, `mcp.ts`, and `sanitize.ts` (public API preserved in `index.ts`).
  2. [x] Added `SKILL.md` YAML frontmatter parser (`name`, `description`, metadata), file count (`64`) / per-file (`1 MiB`) / total (`8 MiB`) caps, fatal UTF-8 validation, and strict base64 validation.
  3. [x] Exported canonical agent skill directory map (`AGENT_SKILL_PATHS` / `getAgentSkillPaths`) for all 5 agents.
  4. [x] Hardened `mcp.ts`: `${env:VAR}` header placeholder validation/hints, safe TOML/JSON serialization, and non-destructive `mergeMcpConfig` / `removeMcpFromConfig` helpers.
  5. [x] Hardened `sanitize.ts`: `.js`/`.mjs`/`.cjs` script flagging + bearer token literal detection (allowing `${env:VAR}`).
  6. [x] Added `skill.test.ts`, `mcp.test.ts`, and `sanitize.test.ts` (replaced old `core-engine.test.ts`).
- **Validation Gate 2A:**
  - [x] `@web-agent-link/core-engine` build, typecheck, and tests green (**10 / 10 pass**).
  - [x] Full monorepo regression suite green (**36 / 36 pass**).

#### Phase 2B — Native Host Skill Installer & MCP Injector (`@web-agent-link/native-host`) *(Completed & Verified)*
- **Depends on:** Phase 2A gate passed.
- **Spec:** [native-host.md §3](./native-host.md#3-phase-2--skill-installer-mcp-injector--security-hardening)
- **Completed:**
  1. [x] Upgraded `src/security.ts` with `assertNoSymlinkInSubpath` (symlink/junction checks), `AGENTLINK_HOME` override for isolated E2E testing, and `LockfileStore` (`~/.agentlink/lock.json`).
  2. [x] Implemented `src/skills.ts` (`skills.list`, `skills.sync`, `skills.remove`) with host-side `CoreEngine` re-verification, `session`/`project`/`global` scopes, atomic stage/swap/rollback writes, script quarantine by default, `cleanupSessionSkills`, and lockfile-checked uninstall.
  3. [x] Implemented `src/mcp.ts` (`mcp.list` redacted metadata only, `stdio` blocked by default requiring both `allowStdioMcp` + `stdioApproved`, ephemeral in-memory session staging + `buildAcpMcpServersPayload`, persistent JSON/TOML merge with timestamped `.bak` backups & clean removal).
  4. [x] Replaced Phase 1 stubs in `src/router.ts` and added a mutation queue serializing `skills.*` / `mcp.*` requests to eliminate concurrent `lock.json` race conditions.
  5. [x] Added `test/phase2b-security.test.ts` (zip-slip, symlink/junction escape, tampered digest, script quarantine, blocked `stdio`, `.bak` merge/remove, secret redaction, spawned binary E2E).
- **Validation Gate 2B:**
  - [x] `native-host` build, typecheck, and tests green (**14 / 14 pass**; **40 / 40 total across monorepo**).
  - *(Note: `buildAcpMcpServersPayload` is tested and ready; live ACP JSON-RPC session loop for `copilot --acp` / `gemini --experimental-acp` remains a follow-on wiring item.)*

#### Phase 2C — Extension Skill & MCP Review / Approval UI (`@web-agent-link/extension`) *(Completed & Verified)*
- **Depends on:** Phase 2B gate passed.
- **Spec:** [extension.md §2](./extension.md#2-phase-2--skill--mcp-review--approval-ui)
- **Completed:**
  1. [x] Added `src/core/approval.ts` (scope downgrade, script opt-in, hard `stdio` gate, `redactMcpForReview`, capped `AuditLogEntry` helpers) and wired `@web-agent-link/core-engine` into the extension.
  2. [x] Added standalone `review-skill.html` / `review-skill.ts` approval card (origin, digest, file tree, `SKILL.md` preview, risk banners, script quarantine toggle, scope selector defaulting to **`session`**).
  3. [x] Added standalone `review-mcp.html` / `review-mcp.ts` approval card (origin, transport/URL, redacted header keys with `${env:VAR}` highlights, disabled Approve button until explicit `stdio` opt-in checkbox is checked, scope selector defaulting to **`session`**).
  4. [x] Wired `BridgeRouter` so `skills.sync` / `mcp.register` **never** hit the native host without explicit approval (and handle window close via `chrome.windows.onRemoved` as cancelled).
  5. [x] Added **Installed** (managed skills & redacted MCP with 1-click **Remove**) and **Audit** tabs in the toolbar popup.
  6. [x] Added `test/approval.test.ts` (cancel blocks host, scope downgrade, `stdio` gate, secret redaction, audit cap, static XSS check).
- **Validation Gate 2C:**
  - [x] Extension build (Chrome + Firefox), typecheck, and tests green (**9 / 9 pass**; **43 / 43 total across monorepo**).
  - *(Note: Reload unpacked `packages/extension/dist/chrome` in Chrome/Edge to see the new **Installed** & **Audit** tabs and review windows during Phase 2D E2E testing.)*

#### Phase 2D — Client APIs, Zero-Install Fallback & Demo (`@web-agent-link/client` + `examples/minimal-web`) *(Completed & Verified)*
- **Depends on:** Phase 2C gate passed.
- **Spec:** [client-and-core.md §4](./client-and-core.md#4-phase-2--skillmcp-client-apis--zero-install-fallback)
- **Completed:**
  1. [x] Extended `AgentLinkClient` with `listSkills`, `syncSkill` (local `CoreEngine` pre-check), `removeSkill`, `listMcp`, `registerMcp`, `removeMcp`, `previewSkill`, and `previewMcp`.
  2. [x] Implemented `packages/client/src/fallback.ts`:
     - **File System Access API** (`saveToDirectoryPicker` / `supportsDirectoryPicker`) writing `SKILL.md` + merged MCP config with `onConfirmOverwrite` warning and script quarantine.
     - Universal dependency-free **`.zip` export** (`createZipArchive` / `downloadFallbackZip`) + **`buildCopyPrompt`** fallback.
  3. [x] Updated `examples/minimal-web/` with **"Send Sample Skill"**, **"Attach Sample HTTP MCP"**, **"Test Blocked stdio MCP"**, **"List Installed"**, and **"Save to Folder / Download .zip / Copy Prompt"** controls.
  4. [x] Added `packages/client/test/phase2d.test.ts` (local pre-check rejections, Skill/MCP APIs, ZIP binary verification, mock `DirectoryHandle` merge/overwrite/quarantine, copy prompt).
- **Validation Gate 2D (Full Phase 2 Exit Gate):**
  - [x] Automated: `npm run validate` passed across all 6 workspaces — **46 / 46 tests passing** (`protocol` 5, `core-engine` 10, `client` 8, `extension` 9, `native-host` 14).
  - [ ] Manual browser check: reload unpacked extension in Chrome/Edge, serve `examples/minimal-web/dist`, click through **Send Sample Skill**, **Attach Sample HTTP MCP**, **Test Blocked stdio MCP**, **Installed / Audit** tabs, and **Save to Folder / Download .zip**.

---

### Phase 3 — Cross-Browser Hardening, Reliability & Diagnostics *(Sequential Subphases)*

**Goal:** Harden session persistence, logging, diagnostics, CLI parser compatibility, and cross-browser extension resilience before investing in Rust/WASM or code-signed installers.

#### Phase 3A — Native Host Reliability, Sessions & Diagnostics (`@web-agent-link/native-host`) *(Completed & Verified)*
- **Spec:** [native-host.md §4](./native-host.md#4-phase-3--reliability-diagnostics--session-persistence)
- **Completed:**
  1. [x] Added `src/sessions.ts` (`SessionStore` persisting `~/.agentlink/sessions.json` with atomic writes and no raw prompts/transcripts; resumes `agentSessionId` across host restarts).
  2. [x] Added `sweepStaleSessionDirs()` run on `main.ts` startup to clean expired `session`-scoped temp skill directories and prune orphaned `lock.json` entries.
  3. [x] Added `src/logger.ts` (`RotatingLogger` writing `~/.agentlink/logs/host.log`, `1 MiB` × `3` files, redacting Bearer literals, `sk-*`, `gh[pousr]_*`, `AKIA*`, private keys).
  4. [x] Added `src/doctor.ts` (`--doctor` and `--doctor --json` modes in `main.ts`) reporting version, OS/Node, detected agents, registered browser manifests (Chrome/Edge/Brave/Firefox), workspace allowlist, redacted lockfile summary, and session count.
  5. [x] Added `test/phase3a-reliability.test.ts` and `test/cli-fixtures.test.ts` (`claude`, `codex`, `copilot`, `gemini` parser quirk fixtures).
  6. *(Carried forward — optional follow-on)* Live ACP JSON-RPC session loop for `copilot --acp` / `gemini --experimental-acp` / `opencode` using existing `buildAcpMcpServersPayload()`.
- **Validation Gate 3A:**
  - [x] `native-host` build, typecheck, and tests green (**22 / 22 pass**; **54 / 54 total across monorepo**).
  - [x] Live `--doctor` verified: 4 agents (`claude`, `codex`, `copilot`, `gemini`), 4 browser manifests (`Chrome`, `Edge`, `Brave`, `Firefox`), redacted lockfile (`1` skill, `1` MCP `[sample-readonly-mcp]`).

#### Phase 3B — Extension Resilience, Error Polish & Security Audit (`@web-agent-link/extension`) *(Automated Checks Completed & Verified)*
- **Spec:** [extension.md §3](./extension.md#3-phase-3--cross-browser-ux-hardening)
- **Completed:**
  1. [x] Added `src/core/errors.ts` (`formatHostErrorBanner`) + `health` protocol mismatch check + inline error banners with Retry button across popup Status & Installed tabs.
  2. [x] Hardened MV3 sleep/wake recovery: `ChunkReassembler.clear()` on host disconnect in `BridgeRouter` + single clean port reconnect retry in `content.ts`.
  3. [x] Added automated security audit & reconnect suite (`test/security-audit.test.ts`): minimal MV3 permissions, strict CSP (`script-src 'self'`), zero unsafe DOM sinks, zero wildcard `postMessage(..., '*')`, stale chunk cleanup & fresh wake reconnect.
  4. [ ] Manual cross-browser check (Chrome, Edge, Brave, Firefox: content script, popup sizing, `connectNative`, storage).
- **Validation Gate 3B:**
  - [x] Extension build (Chrome + Firefox), typecheck, and tests green (**13 / 13 pass**; **58 / 58 total across monorepo**).

#### Phase 3C — Phase 3 Exit Gate & Carry-Forward Checks *(Automated Gate Completed & Verified)*
- **Completed:**
  1. [x] Full monorepo `npm run validate` passed across all 6 workspaces (**58 / 58 tests passing**: `protocol` 5, `core-engine` 10, `client` 8, `extension` 13, `native-host` 22).
  2. [x] Live `node packages/native-host/dist/src/main.js --doctor` clean on this PC (4 agents detected, 4 browser manifests registered, workspace `ok`, redacted lockfile).
  3. *(Optional polish carried forward)* ESLint/formatting config and Playwright `content.ts` browser-harness test.
- **Validation Gate 3C:**
  - [x] Automated suite + live `--doctor` clean.
  - [ ] Manual cross-browser spot-check across Chrome/Edge/Brave/Firefox before Phase 4 release packaging.

---

### Phase 4 — Rust `core-wasm`, Optional WASI Sandbox & Signed Distribution *(Core Artifacts Complete; External Release Steps Remaining)*

**Goal:** Harden cross-runtime guarantees, enable optional sandboxed `.wasm` skill tools if validated, and make installation 1-click for non-technical users.

1. **[x] [Component 1]** Rust `core-wasm` crate & WebCrypto Ed25519 ([client-and-core.md §5](./client-and-core.md#5-phase-4--core-wasm-rust--wasm-upgrade))
   - Scaffolded `packages/core-wasm/` (`skill.rs`, `mcp.rs`, `sanitize.rs`, `sig.rs` with `ed25519-dalek`) — `cargo test` **4 / 4 passing**.
   - Added native WebCrypto Ed25519 `verifySignature()` in TS `core-engine` (**11 / 11 tests passing**).
   - *Pending external tool:* install `wasm-pack` + `wasm32-unknown-unknown` to emit `pkg/web` & `pkg/node` `.wasm` artifacts and swap defaults.
2. **[ ] [Component 3]** *(Optional)* WASI tool sandbox ([native-host.md §5](./native-host.md#5-phase-4-optional--wasi-skill-tool-sandbox))
   - Deferred until a real use case needs untrusted local `.wasm` helper tools.
3. **[x] [Component 3]** Standalone bundle & installer templates ([native-host.md §6](./native-host.md#6-phase-4--standalone-binary--signed-installers))
   - Bundled single-file `packages/native-host/dist/standalone/agentlink-host.cjs` (**81 KB**, verified live with `--doctor`).
   - Added Node 22 SEA config (`installers/windows/sea-config.json`), Inno Setup template (`installers/windows/agentlink.iss`), macOS & Linux per-user install/uninstall scripts, and [installers/README.md](../installers/README.md).
   - *Pending external tools/certs:* Inno Setup compile, Windows Authenticode & Apple notarization certs, clean-VM non-Node test.
4. **[x] [Component 2]** Helper Download CTA & store listing prep ([extension.md §4](./extension.md#4-phase-4--store-publishing-onboarding--safari))
   - Added OS-aware **"Download AgentLink Helper"** CTA card + **For Developers** CLI snippet + **Check Again** button in extension popup.
   - Added [STORE_LISTING.md](../packages/extension/STORE_LISTING.md) with Chrome/Edge/AMO justifications.
   - *Pending external accounts:* publish to stores, pin final extension ID into `installers/`, optional Safari Xcode wrapper.
5. **Phase 4 Validation**
   - [x] `cargo test` (**4 / 4 pass**), monorepo `npm run validate` (**59 / 59 pass**), standalone bundle `--doctor` verified (`81 KB`).
   - [ ] Release gate: fresh Windows/macOS clean-VM test with signed installers and published store extension.

---

### Post-Core — Publishing, Stores & Secure Installer Distribution

Full release plan covering repo hygiene, `LICENSE`/`PRIVACY.md`/`SECURITY.md`, documentation, GitHub Actions CI + CodeQL + Dependabot, npm Trusted Publishing with provenance, signed/attested installers on GitHub Releases, Chrome/Edge/Firefox store submission order, and post-launch maintenance: [PUBLISHING_PLAN.md](./PUBLISHING_PLAN.md).

---

### Post-Core / Separate Consumer Integration — `quant-terminal`

All `quant-terminal`-specific integration tasks (`CODE <GO>`, `LocalAgentPanel.tsx`, screen context chip, Docker isolation check) are tracked separately to be executed at the end: [quant-terminal-integration.md](./quant-terminal-integration.md).

---

## Locked Decisions

1. **MVP slice:** Full live chat + Skills/MCP across sequential Phase 2 subphases (`2A` → `2B` → `2C` → `2D`).
2. **Native host runtime:** TypeScript on Node 22 first (verified in Phase 1); bundle into a single standalone signed binary in Phase 4.
3. **WASI tool sandbox:** Deferred to Phase 4 until real consumer usage confirms local untrusted executable tools are needed.
