# Troubleshooting Guide

## 1. Run Host Diagnostics (`--doctor`)
Run the built-in diagnostic command to inspect detected CLIs, browser manifest registration, allowlisted workspaces, and redacted lockfile counts:

```bash
node packages/native-host/dist/src/main.js --doctor
# Or with the standalone bundle:
node packages/native-host/dist/standalone/agentlink-host.cjs --doctor
# Machine-readable JSON:
node packages/native-host/dist/src/main.js --doctor --json
```

## 2. Check Logs
Operational logs rotate automatically (`1 MiB` × `3` files) with secret redaction at:
- **Windows:** `%USERPROFILE%\.agentlink\logs\host.log`
- **macOS / Linux:** `~/.agentlink/logs/host.log`

*(Diagnostics are never written to `stdout` so binary Native Messaging framing stays intact.)*

## 3. Common Issues

| Symptom | Cause | Fix |
| --- | --- | --- |
| **`Helper Not Installed` (`HOST_MISSING`)** | Native Messaging manifest not registered for your browser or wrong extension ID. | Re-run the helper installer (or `npm run register:dev -w @web-agent-link/native-host -- <extension-id>`) and verify with `--doctor`. |
| **`Update Required` (`PROTOCOL_MISMATCH`)** | Extension and helper use different protocol versions. | Update both extension and helper to matching versions, then click **Retry**. |
| **`ORIGIN_DENIED`** | Site isn't approved or uses non-loopback `http://`. | Use `https://` (or `http://localhost` / `http://127.0.0.1`) and click **Allow** in the AgentLink popup. |
| **`STDIO_BLOCKED`** | Web apps cannot register `stdio` MCP commands by default. | Prefer `http`/`sse` MCP. If strictly needed locally, set `"allowStdioMcp": true` in `~/.agentlink/config.json` **and** check the opt-in box in the review window. |
| **`PATH_REJECTED`** | Requested `cwd` outside `allowedWorkspaces`, traversal path, Windows reserved name, or symlink/junction. | Add the target project folder to `allowedWorkspaces` in `~/.agentlink/config.json` and avoid symlinks. |
| **Agent not detected** | CLI not on `PATH` or installed in a custom directory. | Confirm `claude`/`codex`/`copilot`/`gemini` runs in your terminal, or add it under `customAgents` in `~/.agentlink/config.json`. |
| **Safari** | Safari Web Extensions require a signed macOS app wrapper. | Use Chrome, Edge, Brave, or Firefox today, or use the zero-install `.zip` / Copy Prompt fallback in Safari. |

## 4. Clean Uninstall
- **Dev registration:** `npm run unregister:dev -w @web-agent-link/native-host`
- **Windows installer:** Settings → Apps → **AgentLink Helper** → Uninstall (removes `%LOCALAPPDATA%\AgentLink\` and `HKCU` registry keys).
- **macOS:** run `installers/macos/uninstall.sh`.
- **Linux:** run `installers/linux/uninstall.sh`.
- **Remove all local config/history:** delete `~/.agentlink/` (`%USERPROFILE%\.agentlink\`).
