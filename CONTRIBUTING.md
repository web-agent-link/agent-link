# Contributing to AgentLink

Thank you for contributing!

## Prerequisites
- **Node.js** `>= 22.0.0` (uses built-in `node:test` and WebCrypto Ed25519)
- **npm** `>= 10`
- *(Optional)* **Rust** (`rustc` / `cargo`) for `packages/core-wasm/`

## Common Commands
```bash
npm ci                 # Install workspace dependencies
npm run validate       # Build + typecheck + run all tests across all workspaces
npm run bundle:standalone -w @web-agent-link/native-host
cargo test --manifest-path packages/core-wasm/Cargo.toml
```

## Development Rules
1. Keep `@web-agent-link/protocol`, `@web-agent-link/core-engine`, and `@web-agent-link/client` **free of Node.js built-in imports**.
2. Never add `innerHTML`, `outerHTML`, `eval`, `new Function`, or wildcard `postMessage(..., '*')` in `packages/extension/`.
3. Never write logs to `stdout` in `packages/native-host/` (stdout carries binary length-prefixed Native Messaging frames only).
4. Never use `shell: true` when spawning external CLIs.
5. Every bug fix or security hardening change must include a focused automated test.

## Pull Requests
- Keep PRs focused and small.
- Ensure `npm run validate` and `cargo test` pass cleanly before opening a PR.
- Update relevant checklists in `docs/` when architecture or behavior changes.
