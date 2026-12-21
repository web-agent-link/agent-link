# `agentlink-core-wasm`

Rust implementation mirroring `@web-agent-link/core-engine`: `SKILL.md` frontmatter & path validation, deterministic SHA-256 tree hashing, script/secret scanning, 5-agent MCP config compilation, and `ed25519-dalek` signature verification.

## Run Native Unit Tests
```bash
cargo test --manifest-path packages/core-wasm/Cargo.toml
```

## Compile `.wasm` Bundles (Optional)
Requires `wasm-pack` and the `wasm32-unknown-unknown` target:
```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack
node packages/core-wasm/scripts/build.mjs
# Emits pkg/web and pkg/node
```
