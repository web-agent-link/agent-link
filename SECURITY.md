# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** open public GitHub issues for security vulnerabilities.

Instead, report vulnerabilities privately via:
- **GitHub Private Vulnerability Reporting:** https://github.com/web-agent-link/agent-link/security/advisories/new

Please include:
- A clear description of the issue and affected package(s) (`@web-agent-link/protocol`, `@web-agent-link/core-engine`, `@web-agent-link/client`, `@web-agent-link/extension`, `@web-agent-link/native-host`, or `packages/core-wasm`).
- Minimal reproduction steps or proof of concept.
- Potential impact and any suggested remediation.

We aim to acknowledge reports within **72 hours** and coordinate a fix and disclosure timeline with you.

## Security Architecture Highlights
- **Zero daemon & zero open TCP port:** on-demand Native Messaging over `stdin`/`stdout` only.
- **Default-deny origin gating:** no web page can reach the native host until explicitly approved.
- **Per-request approval cards** for `skills.sync` and `mcp.register`, defaulting to `session` scope.
- **`stdio` MCP blocked by default:** requires both local `allowStdioMcp: true` and explicit opt-in checkbox approval.
- **Path & symlink containment:** canonical path checks, Windows reserved-name rejection, `fs.realpathSync` jail, and symlink/junction blocking.
- **Script quarantine by default:** executable scripts inside skill bundles are not written unless explicitly allowed.
- **Secret redaction:** `mcp.list`, `lock.json`, review UIs, and rotating logs redact raw header/token/env secret values.
- **Safe process spawning:** `shell: false` always, with Windows `.ps1`/`.cmd` shim unwrapping.
