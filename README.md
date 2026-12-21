# AgentLink (`@web-agent-link/*`)

**Zero-daemon, privacy-first bridge** that lets any web app interact directly with coding/research agents installed on the user's own PC (`claude`, `codex`, `copilot`, `gemini`, `opencode`, or custom CLIs) — sending:

1. **Streaming chat turns** (with live context and cancellation)
2. **Skill bundles** (`SKILL.md` + `references/` + optional quarantined scripts)
3. **MCP server configs** (`http`/`sse` endpoints and tightly gated `stdio` entries)

No cloud relay. No always-running background daemon. No open localhost port. No CORS or Private Network Access prompts.

```mermaid
flowchart LR
    WebApp["Any Web App"] --> SDK["@web-agent-link/client"]
    SDK --> CS["Content Script\n(origin + channel checks)"]
    CS --> Ext["MV3 Extension\n(consent + review UI)"]
    Ext -- "Native Messaging\n(stdin/stdout only)" --> Host["agentlink-host\n(on demand, 0% idle CPU)"]
    Host --> Agents["claude | codex | copilot |\ngemini | opencode | custom"]
```

---

## For Users

1. **Install the AgentLink browser extension** *(Chrome, Edge, Brave, or Firefox)*.
2. **Install the lightweight AgentLink Helper** from the extension popup (per-user installer — no admin password, no Node.js required, no background service).
3. Open a compatible web app, click **Allow** for that exact site, and start chatting or syncing session-scoped skills & MCP servers.

*(Don't want to install anything? Supported web apps also offer zero-install **Save to Folder**, **Download `.zip`**, and **Copy Prompt** fallbacks.)*

## For Web App Developers

```bash
npm install @web-agent-link/client
```

```ts
import { AgentLinkClient } from '@web-agent-link/client';

const client = new AgentLinkClient();
const status = await client.detect(); // 'ready' | 'needs-consent' | 'no-host' | 'no-extension' | 'protocol-mismatch'

if (status.status === 'ready') {
  const agents = await client.listAgents();
  await client.streamChat(
    { agentId: agents[0].id, prompt: 'Summarize the latest changes', permissionMode: 'read-only' },
    { onEvent: (ev) => console.log(ev) },
  );
}
```

See [docs/INTEGRATION.md](./docs/INTEGRATION.md) for Skill bundles, MCP configs, `AbortController` cancellation, and zero-install fallbacks.

---

## Packages

| Package | Purpose |
| --- | --- |
| [`@web-agent-link/protocol`](./packages/protocol/README.md) | Canonical `v1` wire types, runtime guards, and JSON Schemas |
| [`@web-agent-link/core-engine`](./packages/core-engine/README.md) | Browser- & Node-safe `SKILL.md` validator, SHA-256 hasher, Ed25519 verifier, safety scanner, and 5-agent MCP compilers |
| [`@web-agent-link/client`](./packages/client/README.md) | Zero-dependency browser SDK + File System Access API / `.zip` / copy-prompt fallbacks |
| [`@web-agent-link/native-host`](./packages/native-host/README.md) | On-demand Native Messaging host, safe CLI spawner, skill/MCP managers, sessions, redacted logs, `--doctor` |
| [`packages/extension`](./packages/extension/STORE_LISTING.md) | MV3 extension (Chrome, Edge, Brave, Firefox) with per-origin consent & Skill/MCP review cards |
| [`packages/core-wasm`](./packages/core-wasm/README.md) | Rust crate mirroring `CoreEngine` + `ed25519-dalek` (ready for `wasm-pack`) |

## Security & Privacy
- **Default-deny origin gating**, per-request Skill/MCP approval cards, and **`session` scope by default**.
- **`stdio` MCP blocked by default**, executable scripts quarantined by default, `shell: false` always.
- **Zero telemetry / zero relay:** see [PRIVACY.md](./PRIVACY.md), [SECURITY.md](./SECURITY.md), and [docs/SECURITY_MODEL.md](./docs/SECURITY_MODEL.md).

## Development

```bash
npm ci
npm run validate                                        # Build + typecheck + 59 tests
npm run bundle:standalone -w @web-agent-link/native-host
cargo test --manifest-path packages/core-wasm/Cargo.toml
```

See [CONTRIBUTING.md](./CONTRIBUTING.md), [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md), and [docs/PUBLISHING_PLAN.md](./docs/PUBLISHING_PLAN.md).

## License
[MIT](./LICENSE)
