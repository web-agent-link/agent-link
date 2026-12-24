# `@web-agent-link/client`

Zero-dependency browser SDK for connecting web apps to locally installed coding agents (`claude`, `codex`, `copilot`, `gemini`, `opencode`, and more) via AgentLink — plus zero-install fallbacks for users without the extension.

## Install SDK
```bash
npm install @web-agent-link/client
```

## End-User Setup (Required to Connect Local Agents)
Tell your users to complete these two one-time steps (no admin rights, no background daemon, no open localhost ports):

1. **Install the AgentLink browser extension** from the Chrome Web Store:  
   https://chromewebstore.google.com/detail/agentlink-%E2%80%94-local-agent-b/dhabblidbcpkkodgmccbhgbfgnclpemd
2. **Download and run the AgentLink native host executable** for their OS (Windows, macOS, or Linux) from GitHub Releases:  
   https://github.com/web-agent-link/agent-link/releases/latest
   - Have at least one supported coding CLI installed locally (e.g. `claude`, `codex`, `copilot`, `gemini`).
   - Open the extension popup to confirm the status badge shows **Host Active** or **Idle / Ready** and your local CLIs are detected.

If a user has not installed the extension yet, your app can still support them using the built-in zero-install fallbacks below (`saveToDirectoryPicker`, `downloadFallbackZip`, `buildCopyPrompt`).

---

## Usage Examples

### 1. Detect Connection Status & Request Origin Consent
```ts
import { AgentLinkClient } from '@web-agent-link/client';

const client = new AgentLinkClient({
  onDisconnect: (err) => console.warn('AgentLink disconnected:', err.code, err.message),
});

let status = await client.detect();

switch (status.status) {
  case 'no-extension':
    // Prompt user to install the extension from the Chrome Web Store link above
    // or offer zero-install fallback (downloadFallbackZip / buildCopyPrompt).
    break;
  case 'no-host':
    // Prompt user to install the native host executable from GitHub Releases.
    break;
  case 'protocol-mismatch':
    // Ask user to update the extension and/or native host executable.
    break;
  case 'needs-consent':
    status = await client.requestConsent();
    break;
  case 'ready':
    console.log('Connected and approved!');
    break;
}
```

### 2. List Agents, Workspaces & Host Health
```ts
const agents = await client.listAgents();
const workspaces = await client.listWorkspaces();
const health = await client.health();

console.log({
  agents: agents.map((a) => `${a.id} (${a.version ?? 'installed'})`),
  workspaces: workspaces.map((w) => w.path),
  activeRuns: health.activeRuns,
  queuedRuns: health.queuedRuns,
  warmWorkers: health.warmWorkers,
});
```

### 3. Pre-Warm a Session & Stream Chat (with Cancellation & `rAF` Batching)
Pre-warming when a user selects an agent or focuses the prompt input eliminates CLI startup latency on Turn 1. Follow-up turns on the same `sessionId` automatically reuse the warm worker.

```ts
const agentId = agents[0].id;
const cwd = workspaces[0]?.path;
const sessionId = 'chat-main';

// Optional: speculatively boot the warm worker before the first message is sent
await client.warmSession({
  agentId,
  sessionId,
  cwd,
  permissionMode: 'read-only',
});

// Stream a turn with smooth animation-frame batching and AbortController cancellation
const controller = new AbortController();

const result = await client.streamChat(
  {
    agentId,
    sessionId,
    cwd,
    prompt: 'Summarize the architecture of this repository.',
    permissionMode: 'read-only',
    // Set isolateWorktree: true to run parallel workspace-write sessions in isolated git worktrees
  },
  {
    signal: controller.signal,
    frameBatching: 'raf',
    onEvent: (ev) => {
      switch (ev.type) {
        case 'run_queued':
          console.log(`Queued at position ${ev.position} (${ev.reason})`);
          break;
        case 'run_started':
          console.log('Started run:', ev.runId);
          break;
        case 'delta':
          process.stdout?.write?.(ev.text);
          break;
        case 'thinking':
          console.debug('Thinking:', ev.text);
          break;
        case 'tool_use':
          console.log('Tool:', ev.name, ev.summary ?? '');
          break;
        case 'error':
          console.error('Stream error:', ev.code, ev.message);
          break;
        case 'done':
          console.log(`Done in ${ev.durationMs}ms (exit ${ev.exitCode})`);
          break;
      }
    },
  },
);

// Abort at any time (works for both queued and active runs; preserves warm workers):
// controller.abort();

// When the user closes the chat/tab, explicitly release the warm worker & ephemeral session artifacts:
await client.closeSession(sessionId);
```

### 4. Skills & MCP Servers
Every sync/register call runs a local `CoreEngine` pre-check before opening the extension's user review dialog.

```ts
// Preview & sync a skill bundle (defaults to safest 'session' scope)
const skillPreview = await client.previewSkill(bundle);
if (skillPreview.valid) {
  await client.syncSkill({ bundle, sessionId, agentId });
}
const installedSkills = await client.listSkills();

// Preview & register an HTTP MCP server (use ${env:VAR} placeholders — never hardcode secrets)
const mcpPreview = await client.previewMcp(mcpSpec, agentId);
if (mcpPreview.valid) {
  await client.registerMcp({ spec: mcpSpec, sessionId, agentId });
}
const installedMcp = await client.listMcp();

// Remove managed items
await client.removeSkill({ id: bundle.id, scope: 'session', agentId });
await client.removeMcp({ name: mcpSpec.name, scope: 'session', agentId });
```

### 5. Zero-Install Fallbacks (No Extension Required)
```ts
import {
  supportsDirectoryPicker,
  saveToDirectoryPicker,
  downloadFallbackZip,
  buildCopyPrompt,
} from '@web-agent-link/client';

// Chrome / Edge: write directly into a user-selected project folder
if (supportsDirectoryPicker()) {
  const dirHandle = await window.showDirectoryPicker();
  await saveToDirectoryPicker(dirHandle, {
    agentId: 'claude',
    bundle,
    mcpSpec,
  });
}

// All browsers (incl. Firefox & Safari): download a pure-TS .zip bundle
downloadFallbackZip({
  agentId: 'claude',
  bundle,
  mcpSpec,
});

// Or generate a copy-paste prompt with inline instructions & MCP config
const text = buildCopyPrompt({
  agentId: 'claude',
  bundle,
  mcpSpec,
});
```

---

## Related Packages & Docs
- **Extension:** [Chrome Web Store](https://chromewebstore.google.com/detail/agentlink-%E2%80%94-local-agent-b/dhabblidbcpkkodgmccbhgbfgnclpemd) · [packages/extension](https://github.com/web-agent-link/agent-link/tree/main/packages/extension)
- **Native Host:** [GitHub Releases](https://github.com/web-agent-link/agent-link/releases/latest) · [`@web-agent-link/native-host`](https://www.npmjs.com/package/@web-agent-link/native-host)
- **Protocol:** [`@web-agent-link/protocol`](https://www.npmjs.com/package/@web-agent-link/protocol)
- **Full Integration Guide:** https://github.com/web-agent-link/agent-link/blob/main/docs/INTEGRATION.md
