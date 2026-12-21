# `@web-agent-link/native-host`

On-demand Native Messaging host (`dev.agentlink.host`) launched by Chrome, Edge, Brave, or Firefox strictly over `stdin`/`stdout` (4-byte LE length-prefixed JSON, `< 768 KB` outbound chunking). Zero open ports, zero idle CPU.

## Developer Usage
```bash
npm run build -w @web-agent-link/native-host
npm run register:dev -w @web-agent-link/native-host -- <32-char-chrome-extension-id>
node dist/src/main.js --doctor         # Diagnostics (agents, manifests, workspaces, redacted lockfile)
node dist/src/main.js --doctor --json
npm run unregister:dev -w @web-agent-link/native-host
```

## Local Configuration (`~/.agentlink/config.json`)
```json
{
  "allowedWorkspaces": ["/path/to/your/workspace"],
  "allowUnsafeModes": false,
  "allowStdioMcp": false,
  "maxConcurrentRuns": 2,
  "runTimeoutMs": 300000,
  "customAgents": []
}
```

## Standalone Bundle
```bash
npm run bundle:standalone -w @web-agent-link/native-host
# Outputs dist/standalone/agentlink-host.cjs (~81 KB) for Node 22 SEA packaging
```

See the main repository at https://github.com/web-agent-link/agent-link.
