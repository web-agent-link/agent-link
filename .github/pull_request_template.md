## Summary
-

## Checklist
- [ ] `npm run validate` passes cleanly
- [ ] `cargo test --manifest-path packages/core-wasm/Cargo.toml` passes (if Rust core changed)
- [ ] No Node.js built-in imports added to `protocol`, `core-engine`, or `client`
- [ ] No `innerHTML` / `outerHTML` / `eval` / wildcard `postMessage(..., '*')` in `extension`
- [ ] No `shell: true` or `stdout` log writes in `native-host`
- [ ] Tests added/updated for any behavior or security change
