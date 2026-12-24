# Security Model

AgentLink bridges untrusted web pages to locally installed coding agents. Every trust boundary is enforced **independently on the host** (never relying solely on browser-side checks).

## Trust Boundaries & Mitigations

| Threat | Mitigation |
| --- | --- |
| **Drive-by website probing local PC** | No open TCP port (Native Messaging `stdin`/`stdout` pipe only). Manifest pins `allowed_origins` strictly to the extension ID. Extension denies all origins until explicitly approved (`https://` or loopback `http://` only). |
| **Forged / cross-frame `postMessage`** | Content script verifies `event.source === window`, `event.origin === window.location.origin`, channel tag, protocol version, and size cap. Responses target `window.location.origin` (never `'*'`). |
| **XSS inside extension popups / review cards** | Automated audit enforces strict CSP (`script-src 'self'`), minimal permissions (`nativeMessaging`, `storage`, `activeTab`), zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`eval`/`new Function`. |
| **RCE via `stdio` MCP from a web page** | `stdio` MCP is **blocked by default** at the review UI (Approve disabled) **and** on the host (`STDIO_BLOCKED`) unless both local `allowStdioMcp: true` **and** explicit opt-in approval are set. |
| **Zip-slip / path traversal / symlink escape** | Canonical path validator rejects `..`, absolute/UNC/drive paths, null bytes, and Windows reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1–9`, `LPT1–9`). Host re-verifies `fs.realpathSync` containment and rejects symlinks/junctions via `lstatSync`. |
| **Untrusted executable scripts in skills** | Executable extensions (`.sh`, `.ps1`, `.py`, `.js`/`.mjs`/`.cjs`, `.bat`, `.cmd`, binaries) are **quarantined (not written)** unless explicitly opted in. |
| **Tampered skill bundles** | Deterministic SHA-256 tree digests verified on client, extension review card, and host. Optional Ed25519 signature verification implemented in both WebCrypto (`core-engine`) and Rust `ed25519-dalek` (`core-wasm`). |
| **Secret exfiltration** | `mcp.list`, `lock.json`, review cards, and `RotatingLogger` redact raw header/token/env values (`Bearer`, `sk-*`, `gh[pousr]_*`, `AKIA*`, private keys). `${env:VAR}` placeholder syntax is encouraged. |
| **Shell injection when spawning CLIs** | Never uses `shell: true`. Windows `.ps1`/`.cmd` shims unwrap directly to `node <entry.js>`. |
| **Privilege escalation / orphan processes** | Safe default permission modes (`read-only`/`default`; no bypass/yolo flags). Process-tree termination on cancel (`taskkill /T /F` on Windows, process group signals on POSIX). |
| **Persistent config corruption** | Ephemeral `session` scope is default for both skills and MCP. Persistent installs create timestamped `.bak` backups, write atomically, and only allow deleting lockfile-tracked bridge entries. |
| **Cross-origin session / worker bleed** | `BridgeRouter` derives an unspoofable `originKey` (`o_<16hex>`) via HMAC-SHA256 from a `TRUSTED_CONTEXTS` salt and strips page-supplied values. Host partitions `SessionStore`, `SkillManager` session dirs, `McpManager.sessionSpecs`, `RunScheduler`, `WorkerPool`, `WorktreeManager`, and shared `codex app-server` processes strictly by `originKey`/`sessionKey`. `origin.revoke` immediately kills active/queued runs, evicts warm workers, and removes ephemeral artifacts. |
| **MCP secret leakage on CLI `argv`** | Ephemeral session/inline MCP configs are written to `0o600` temp files (`~/.agentlink/sessions/<sessionKey>/mcp.json`) and passed by path (`--mcp-config <file>` / `--additional-mcp-config @<file>`), never inline in process arguments. |
| **Overlapping workspace / `.git` corruption** | `RunScheduler` enforces path-ancestry and enclosing `.git`-root write locks for mutating runs (`sameCwdWritePolicy: 'queue'`). Opt-in `isolateWorktree: true` creates host-managed detached worktrees under `~/.agentlink/worktrees/<sessionKey>` with symlink checks. |

## Reporting Vulnerabilities
See [SECURITY.md](../SECURITY.md).
