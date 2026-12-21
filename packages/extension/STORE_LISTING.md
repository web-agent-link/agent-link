# AgentLink Browser Extension — Store Listing & Reviewer Notes

## Summary
AgentLink connects web apps **you explicitly approve** to locally installed coding/research CLI agents (`claude`, `codex`, `copilot`, `gemini`, `opencode`) using an **on-demand** Native Messaging helper (`dev.agentlink.host`). There is **no background daemon**, **no open localhost port**, and **no cloud relay**.

## Minimal Permissions Justification
- **`nativeMessaging`:** Launches the user-installed, per-user `dev.agentlink.host` executable strictly over `stdin`/`stdout` when an approved origin makes a request.
- **`storage`:** Stores per-origin Allow/Deny decisions and a capped (50-entry) local security audit log. Nothing leaves the user's machine.
- **`activeTab`:** Reads the active tab's origin only when the user clicks the toolbar icon so they can click **Allow / Revoke** for that site.

## Security & Privacy Highlights (Reviewer Notes)
1. **Default deny:** No website can reach the native host until the user clicks **Allow** for that exact `https://` (or loopback `http://localhost` / `http://127.0.0.1`) origin.
2. **Per-request approval cards:**
   - Skill bundles (`SKILL.md`) display origin, SHA-256 digest, file tree, safety warnings, script quarantine toggle (disabled by default), and default to **`session`** scope.
   - MCP servers display redacted header key names only (never raw token values), block **`stdio`** execution unless the user explicitly checks the opt-in confirmation showing exact `command` and `args`, and default to **`session`** scope.
3. **Strict CSP & safe DOM:** `script-src 'self'`; zero `eval`, zero `innerHTML`, zero wildcard `postMessage(..., '*')`.
4. **No telemetry:** Zero analytics, zero remote scripts, zero third-party data collection.

## Targets
- **Chrome Web Store:** upload zipped `packages/extension/dist/chrome/`.
- **Microsoft Edge Add-ons:** upload zipped `packages/extension/dist/chrome/`.
- **Firefox Add-ons (AMO):** upload zipped `packages/extension/dist/firefox/` (provide repo source code for reviewer reproducibility).
- **Safari (optional follow-on):** wrap `dist/chrome/` + signed `agentlink-host` binary inside a signed macOS Xcode Safari Web Extension app container with matching bundle identifier and entitlements.
