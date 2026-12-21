# `@web-agent-link/protocol`

Canonical `v1` wire protocol types, constants, runtime type guards, and JSON Schemas shared across the AgentLink browser SDK, MV3 extension, and on-demand native host. Zero Node.js dependencies.

## Install
```bash
npm install @web-agent-link/protocol
```

## Exports
- **Constants:** `PROTOCOL_VERSION`, `NATIVE_HOST_NAME`, `WINDOW_CHANNEL`, `CHUNK_THRESHOLD_BYTES`, `MAX_INBOUND_FRAME_BYTES`, `MAX_PROMPT_BYTES`
- **Envelopes & guards:** `isRequestEnvelope`, `isResponseEnvelope`, `isStreamEventEnvelope`, `isChunkEnvelope`, `isWindowMessage`, `makeRequest`, `makeResponse`, `makeError`, `makeErrorResponse`
- **Schemas:** `SCHEMAS`, `REQUEST_ENVELOPE_SCHEMA`, `SKILL_BUNDLE_SCHEMA`, `MCP_SERVER_SPEC_SCHEMA`
- **Types:** `AgentInfo`, `AgentStreamEvent`, `ChatRequest`, `SkillBundle`, `McpServerSpec`, `WasmToolManifest`, `CoreEngine`, `DetectResult`, `HealthInfo`, `ErrorCode`

See the main repository at https://github.com/web-agent-link/agent-link.
