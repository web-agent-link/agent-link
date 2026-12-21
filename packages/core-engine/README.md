# `@web-agent-link/core-engine`

Browser-, extension-, and Node-safe implementation of AgentLink's `CoreEngine` interface. Zero Node.js built-in imports.

## Install
```bash
npm install @web-agent-link/core-engine
```

## Capabilities
- **Skill validation (`skill.ts`):** `SKILL.md` YAML frontmatter parsing, canonical path-traversal & Windows-reserved-name rejection, file count/size caps (`64` files / `1 MiB` file / `8 MiB` total), strict base64 & fatal UTF-8 decoding, deterministic SHA-256 tree digest (`crypto.subtle`), and 5-agent skill path mapping (`AGENT_SKILL_PATHS`).
- **MCP compilation (`mcp.ts`):** URL/name/transport checks, `${env:VAR}` placeholder detection, exact JSON/TOML compilers for **Claude Code**, **OpenAI Codex**, **GitHub Copilot**, **Gemini CLI**, and **OpenCode**, plus non-destructive `mergeMcpConfig` / `removeMcpFromConfig`.
- **Safety scanning (`sanitize.ts`):** flags executable script extensions (`.sh`, `.ps1`, `.py`, `.js`, binaries, etc.) and potential hardcoded secrets/bearer token literals (allowing `${env:VAR}`).
- **Signatures:** native WebCrypto **Ed25519** `verifySignature(digest, signature, publicKeyHex)`.

See the main repository at https://github.com/web-agent-link/agent-link.
