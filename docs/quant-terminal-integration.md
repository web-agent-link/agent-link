# Consumer Integration: `quant-terminal` (`CODE <GO>`)

**Status:** Deferred — execute **after** AgentLink core phases (Phases 1–4) are complete and validated.  
**Parent Plan:** [PLAN.md](./PLAN.md)  
**SDK Consumed:** `@web-agent-link/client`

This file isolates all `quant-terminal`-specific integration work so the AgentLink monorepo remains completely app-agnostic.

---

## Integration Tasks

- [ ] Add `'CODE'` to `PanelType` + AgentLink UI state types in `quant-terminal/lib/types.ts`.
- [ ] Route `CODE`, `CLI`, `LOCAL` → `'CODE'` in `quant-terminal/lib/command-router.ts`.
- [ ] Create `quant-terminal/components/panels/LocalAgentPanel.tsx` using `@web-agent-link/client`:
  - [ ] Terminal-matched styling (`#05080c`, `#090e14`, `#ff9e00`, `#00e5ff`, `#1f2e3d`).
  - [ ] Clear state handling for `no-extension`, `no-host`, `needs-consent`, `protocol-mismatch`, and `ready`.
  - [ ] Agent / workspace / permission dropdowns, streaming chat with collapsible tool events, Stop button (`AbortController`), session history / new / resume.
  - [ ] One-click **"Attach Screen Context"** chip (active panel/symbols snapshot).
  - [ ] One-click **"Send Skill"** (e.g., workspace skills) and **"Attach MCP"** actions, plus automatic zero-install fallback button (`saveToDirectoryPicker` / `.zip` / copy-prompt) when the extension isn't installed.
- [ ] Wire `LocalAgentPanel` in `quant-terminal/components/terminal/TiledGrid.tsx`.
- [ ] Add toolbar button in `quant-terminal/components/terminal/FunctionKeyBar.tsx`.
- [ ] Document `CODE <GO>` in `quant-terminal/components/panels/TerminalHelpModal.tsx`.
- [ ] Decide layout behavior on `CODE <GO>` (keep current split/quad layout vs. maximize to `single`).

---

## Verification Gate

- [ ] Confirm `quant-terminal`'s production Docker build and all other panels work cleanly with zero coupling to the native host or extension.
- [ ] Verify disconnected experience (no extension / no helper) shows clean setup instructions + zero-install fallback.
- [ ] Verify daily live workflow across at least 2 agents (`claude` and `codex`): screen context attachment, streaming turn, mid-run cancel, Skill sync (`session` scope), and MCP attach.
