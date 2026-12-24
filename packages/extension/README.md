# `@web-agent-link/extension`

MV3 browser extension for Chrome, Edge, Brave, and Firefox that securely bridges approved web apps to the local AgentLink native host (`dev.agentlink.host`).

## Install the Extension
- **Chrome Web Store:** https://chromewebstore.google.com/detail/agentlink-%E2%80%94-local-agent-b/dhabblidbcpkkodgmccbhgbfgnclpemd

You will also need the local native host executable from [GitHub Releases](https://github.com/web-agent-link/agent-link/releases/latest) (see [`@web-agent-link/native-host`](https://www.npmjs.com/package/@web-agent-link/native-host)).

## How It Is Used by `@web-agent-link/client`
Web apps do not call extension APIs directly. Instead, apps use [`@web-agent-link/client`](https://www.npmjs.com/package/@web-agent-link/client), which talks to this extension's content script over a dedicated `MessageChannel` (`MessagePort`, with automatic `window.postMessage` fallback). The extension enforces per-origin consent, derives an unspoofable HMAC `originKey`, manages the on-demand `connectNative` pipe (with idle grace disconnect), and relays streaming responses and cancellations back to the page.

For installation steps and complete web-app usage examples, see [`@web-agent-link/client`](https://www.npmjs.com/package/@web-agent-link/client) ([GitHub](https://github.com/web-agent-link/agent-link/tree/main/packages/client)).

## Build from Source (Developers)
```bash
npm run build -w @web-agent-link/extension
npm run test -w @web-agent-link/extension
# Outputs dist/chrome/ and dist/firefox/
```

Repository: https://github.com/web-agent-link/agent-link
