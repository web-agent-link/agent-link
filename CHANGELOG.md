# Changelog

All notable changes to AgentLink will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — Unreleased

### Added
- **`@web-agent-link/protocol`**: Canonical `v1` envelopes, chunk framing (`< 768 KB`), stream event types, error codes, runtime type guards, and JSON Schemas.
- **`@web-agent-link/core-engine`**: `SKILL.md` YAML frontmatter parser, path traversal / Windows reserved-name guards, file count/size caps, strict base64 & fatal UTF-8 validation, deterministic SHA-256 tree digest, native WebCrypto Ed25519 signature verification, script/secret scanner, 5-agent MCP compilers, and non-destructive JSON/TOML merge/remove helpers.
- **`@web-agent-link/client`**: Zero-dependency browser SDK (`detect`, `requestConsent`, `health`, `listAgents`, `listWorkspaces`, `streamChat`, `cancelRun`, `onDisconnect`, Skill/MCP APIs with local pre-checks, previews) plus zero-install fallbacks (File System Access API `saveToDirectoryPicker`, pure-TS CRC-32 `.zip` export, `buildCopyPrompt`).
- **`@web-agent-link/extension`**: Chrome/Edge/Brave/Firefox MV3 extension with minimal permissions, strict CSP, content-script relay, multi-tab isolation, chunk reassembly, standalone consent & Skill/MCP review windows, scope downgrade enforcement, hard `stdio` opt-in gate, **Status / Installed / Audit** popup tabs, OS-aware Helper Download CTA, actionable error banners, and automated security audit tests.
- **`@web-agent-link/native-host`**: On-demand Native Messaging host (`stdin`/`stdout` length-prefixed JSON), `shell: false` safe process spawner with Windows `.ps1`/`.cmd` shim unwrapping, direct CLI adapters (`claude`, `codex`, `copilot`, `gemini`, `opencode`, `custom`), `SkillManager` (atomic writes, script quarantine, lockfile checks), `McpManager` (redacted listing, `stdio` block, ephemeral session staging, `.bak` backups), `SessionStore`, stale session sweeper, secret-redacted `RotatingLogger`, `--doctor` diagnostics, and `81 KB` standalone bundle.
- **`packages/core-wasm`**: Rust crate mirroring `CoreEngine` validation, hashing, MCP compilation, sanitization, and `ed25519-dalek` verification (with `wasm-bindgen` feature ready for `wasm-pack`).
- **`installers/`**: Per-user Windows (Inno Setup + Node 22 SEA config), macOS, and Linux installer/uninstaller templates.
