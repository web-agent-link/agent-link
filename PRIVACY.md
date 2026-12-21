# Privacy Policy — AgentLink

**Last updated:** December 21, 2026

AgentLink is built with a **local-first, zero-telemetry** design.

## 1. What AgentLink Collects
- **Nothing.** AgentLink does **not** collect analytics, telemetry, crash reports, usage metrics, or personal information.
- AgentLink operates **no cloud relay servers**. All prompts, workspace context, skill bundles (`SKILL.md`), and MCP configurations travel strictly between your browser and the on-demand Native Messaging helper (`dev.agentlink.host`) running on your own computer.

## 2. What Is Stored Locally on Your Device
- **Browser Extension (`chrome.storage.local`):**
  - Exact website origins (`https://...` or loopback `http://localhost` / `http://127.0.0.1`) that you explicitly **Allow** or **Deny**.
  - A capped local security audit log (up to **50** recent entries: action, target name, origin, timestamp, and outcome — never raw secret values).
- **Native Host (`~/.agentlink/`):**
  - `config.json`: your allowlisted workspace folders and security opt-ins.
  - `lock.json`: bridge-managed skill metadata (paths, SHA-256 digests) and **redacted** MCP metadata (header/env key names only — never raw token values).
  - `sessions.json`: lightweight CLI resume metadata (session ID, agent ID, CLI resume ID, cwd, timestamps — **no raw prompts or chat transcripts**).
  - `logs/host.log`: secret-redacted rotating operational logs (`1 MiB` × `3` files).

## 3. Third-Party Services
- When you send a prompt to a locally installed coding agent (such as Claude Code, OpenAI Codex, GitHub Copilot CLI, Gemini CLI, or OpenCode), that agent communicates directly with its own configured model provider under that provider's terms and privacy policy. AgentLink does not intercept or receive those credentials or payloads.

## 4. Deleting Your Data
- Click **Revoke** or **Remove** anytime in the AgentLink extension popup to remove approved sites, installed skills, or MCP entries.
- Uninstall the AgentLink Helper and remove `~/.agentlink/` to delete all local state.

## 5. Contact
For privacy questions, open a discussion or issue at: **https://github.com/web-agent-link/agent-link/issues**.
