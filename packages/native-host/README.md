# `@web-agent-link/native-host`

On-demand Native Messaging host (`dev.agentlink.host`) launched by Chrome, Edge, Brave, or Firefox strictly over `stdin`/`stdout` (4-byte LE length-prefixed JSON, escape-safe chunking under Chromium's 1 MB limit). Zero open TCP ports, zero background daemon, zero idle CPU.

## Install (End Users)
1. **Browser Extension (Chrome Web Store):** https://chromewebstore.google.com/detail/agentlink-%E2%80%94-local-agent-b/dhabblidbcpkkodgmccbhgbfgnclpemd
2. **Native Host Executable (GitHub Releases):** https://github.com/web-agent-link/agent-link/releases/latest
   - Download the installer/executable for your OS (Windows, macOS, or Linux). Per-user install, no admin password or background service required.

## How It Is Used by `@web-agent-link/client`
Web apps communicate through [`@web-agent-link/client`](https://www.npmjs.com/package/@web-agent-link/client) → the browser extension → this native host. The host schedules concurrent runs, manages warm persistent CLI workers (`claude`, `codex`, ACP v1 agents like `copilot`/`gemini`/`opencode`), enforces workspace/origin isolation, and exits automatically when idle.

For full end-user setup and web-app usage examples, see [`@web-agent-link/client`](https://www.npmjs.com/package/@web-agent-link/client) ([GitHub](https://github.com/web-agent-link/agent-link/tree/main/packages/client)).

## Developer Usage
```bash
npm run build -w @web-agent-link/native-host
npm run register:dev -w @web-agent-link/native-host -- <32-char-chrome-extension-id>
node dist/src/main.js --doctor         # Diagnostics (agents, transport modes, manifests, config)
node dist/src/main.js --doctor --json
npm run unregister:dev -w @web-agent-link/native-host
```

## Local Configuration (`~/.agentlink/config.json`)
```json
{
  "allowedWorkspaces": ["/path/to/your/workspace"],
  "allowUnsafeModes": false,
  "allowStdioMcp": false,
  "maxConcurrentRuns": 4,
  "maxConcurrentPerAgent": 2,
  "maxQueuedRuns": 16,
  "maxWarmWorkers": 4,
  "workerIdleTtlMs": 300000,
  "runTimeoutMs": 300000,
  "deltaCoalesceMs": 16,
  "sameCwdWritePolicy": "queue",
  "enablePersistentWorkers": true,
  "enableAcpTransports": true,
  "enableCodexAppServer": true,
  "enableSharedCodexAppServer": false,
  "customAgents": []
}
```

## Standalone Bundle & Benchmarks
```bash
npm run bundle:standalone -w @web-agent-link/native-host
# Outputs dist/standalone/agentlink-host.cjs (~288 KB) for Node 22 SEA packaging
node dist/scripts/bench-concurrency.js
```

Repository: https://github.com/web-agent-link/agent-link
