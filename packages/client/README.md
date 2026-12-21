# `@web-agent-link/client`

Zero-dependency browser SDK for connecting web apps to locally installed coding agents via the AgentLink extension — plus zero-install fallbacks for users without the extension.

## Install
```bash
npm install @web-agent-link/client
```

## Quickstart
```ts
import { AgentLinkClient, downloadFallbackZip } from '@web-agent-link/client';

const client = new AgentLinkClient({
  onDisconnect: (err) => console.warn('Host disconnected:', err.code),
});

const status = await client.detect();
if (status.status === 'needs-consent') {
  await client.requestConsent();
} else if (status.status === 'ready') {
  const agents = await client.listAgents();
  const controller = new AbortController();
  await client.streamChat(
    { agentId: agents[0].id, prompt: 'Review this config', permissionMode: 'read-only' },
    { signal: controller.signal, onEvent: (ev) => console.log(ev) },
  );
}
```

## Skills, MCP & Zero-Install Fallbacks
- `previewSkill(bundle)`, `syncSkill(input)`, `listSkills()`, `removeSkill(input)` (runs local `CoreEngine` pre-check first)
- `previewMcp(spec, agentId)`, `registerMcp(input)`, `listMcp()`, `removeMcp(input)`
- `saveToDirectoryPicker(handle, options)` (File System Access API), `downloadFallbackZip(options)` (pure-TS `.zip`), `buildCopyPrompt(options)`

Full guide: https://github.com/web-agent-link/agent-link/blob/main/docs/INTEGRATION.md
