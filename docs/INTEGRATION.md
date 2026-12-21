# Web App Integration Guide

Integrate `@web-agent-link/client` into **any** browser app (React, Next.js, Vue, Svelte, or plain HTML).

## 1. Install
```bash
npm install @web-agent-link/client
```

## 2. Detect Connection State
```ts
import { AgentLinkClient } from '@web-agent-link/client';

const client = new AgentLinkClient({
  onDisconnect(err) {
    console.warn('AgentLink disconnected:', err.code, err.message);
  },
});

const detection = await client.detect();
switch (detection.status) {
  case 'no-extension':
    // Show extension install link + zero-install fallback buttons
    break;
  case 'no-host':
    // Prompt user to install the lightweight AgentLink Helper
    break;
  case 'needs-consent':
    // Trigger popup approval window
    await client.requestConsent();
    break;
  case 'protocol-mismatch':
    // Prompt user to update helper/extension
    break;
  case 'ready':
    // Safe to listAgents(), listWorkspaces(), streamChat(), syncSkill(), registerMcp()
    break;
}
```

## 3. Stream Chat & Cancel Cleanly
```ts
const controller = new AbortController();

await client.streamChat(
  {
    agentId: 'claude',
    prompt: 'Analyze recent errors',
    cwd: selectedWorkspacePath,
    permissionMode: 'read-only', // 'read-only' | 'default' | 'workspace-write'
    context: { panel: 'logs', note: 'optional structured context' },
  },
  {
    signal: controller.signal,
    onEvent(ev) {
      if (ev.type === 'delta') appendText(ev.text);
      if (ev.type === 'tool_use') showTool(ev.name, ev.summary);
      if (ev.type === 'error') showError(ev.code, ev.message);
    },
  },
);

// Mid-run cancel:
// controller.abort();
```

## 4. Send a Skill Bundle (`SKILL.md`)
Always compute the canonical SHA-256 digest with `createTsCoreEngine()` so the extension and native host can verify integrity:

```ts
import { createTsCoreEngine, type SkillBundle } from '@web-agent-link/client';

const engine = createTsCoreEngine();
const toBase64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

const files: SkillBundle['files'] = [
  {
    path: 'SKILL.md',
    contentBase64: toBase64('---\nname: my-skill\ndescription: "Short description"\n---\n\n# My Skill\n'),
    mime: 'text/markdown',
  },
];

const bundle: SkillBundle = {
  id: 'my-skill',
  version: '1.0.0',
  scope: 'session', // User can downgrade/adjust in the extension review window
  files,
  wasmTools: [],
  sha256: await engine.computeBundleDigest(files),
};

await client.syncSkill({ bundle, agentId: 'claude' });
```

## 5. Attach an MCP Server (`${env:VAR}` Best Practice)
Never pass raw API tokens through browser code when you can reference an environment variable on the user's PC:

```ts
await client.registerMcp({
  agentId: 'claude',
  spec: {
    name: 'my-app-readonly',
    transport: 'http', // 'stdio' is blocked by default
    url: 'https://your-app.example.com/mcp',
    headers: { Authorization: 'Bearer ${env:MY_APP_MCP_TOKEN}' },
    scope: 'session',
    allowedTools: ['read_status'],
  },
});
```

## 6. Zero-Install Fallback (No Extension Required)
```ts
import {
  buildCopyPrompt,
  downloadFallbackZip,
  saveToDirectoryPicker,
  supportsDirectoryPicker,
} from '@web-agent-link/client';

// Chrome / Edge: write directly into a user-chosen project folder
if (supportsDirectoryPicker()) {
  const dirHandle = await (window as any).showDirectoryPicker();
  await saveToDirectoryPicker(dirHandle, { bundle, mcpSpec, agentId: 'claude' }, {
    onConfirmOverwrite: (path) => window.confirm(`Overwrite ${path}?`),
  });
}

// All browsers (incl. Safari & Firefox): download a ready-to-unzip archive
downloadFallbackZip({ bundle, mcpSpec, agentId: 'claude' });

// Or copy a self-contained prompt:
const text = buildCopyPrompt({ bundle, mcpSpec, agentId: 'claude' });
await navigator.clipboard.writeText(text);
```

See a working standalone example in [examples/minimal-web/](../examples/minimal-web/).
