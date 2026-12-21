import {
  MAX_INBOUND_FRAME_BYTES,
  PROTOCOL_VERSION,
  WINDOW_CHANNEL,
  isRequestEnvelope,
  isStreamEventEnvelope,
  isWindowMessage,
  makeError,
  makeErrorResponse,
  makeRequest,
} from '@web-agent-link/protocol';

const PORT_NAME = 'agentlink-page-bridge';

let pagePort: chrome.runtime.Port | null = null;
const activeRunIds = new Set<string>();

function ensurePort(): chrome.runtime.Port {
  if (pagePort) return pagePort;
  const port = chrome.runtime.connect({ name: PORT_NAME });
  port.onMessage.addListener((msg) => {
    if (isStreamEventEnvelope(msg)) {
      if (msg.event.type === 'run_started') activeRunIds.add(msg.event.runId);
      if (msg.event.type === 'done') activeRunIds.clear();
    }
    window.postMessage(
      {
        channel: WINDOW_CHANNEL,
        direction: 'ext-to-page',
        protocol: PROTOCOL_VERSION,
        message: msg,
      },
      window.location.origin,
    );
  });
  port.onDisconnect.addListener(() => {
    pagePort = null;
    activeRunIds.clear();
  });
  pagePort = port;
  return port;
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;
  if (!isWindowMessage(event.data, 'page-to-ext')) return;

  const payload = event.data.message;
  if (!isRequestEnvelope(payload)) {
    const id =
      typeof payload === 'object' && payload !== null && 'id' in payload && typeof payload.id === 'string'
        ? payload.id
        : 'unknown';
    window.postMessage(
      {
        channel: WINDOW_CHANNEL,
        direction: 'ext-to-page',
        protocol: PROTOCOL_VERSION,
        message: makeErrorResponse(id, makeError('INVALID_REQUEST', 'Malformed AgentLink request')),
      },
      window.location.origin,
    );
    return;
  }

  let approxBytes = 0;
  try {
    approxBytes = JSON.stringify(payload).length;
  } catch {
    return;
  }
  if (approxBytes > MAX_INBOUND_FRAME_BYTES) {
    window.postMessage(
      {
        channel: WINDOW_CHANNEL,
        direction: 'ext-to-page',
        protocol: PROTOCOL_VERSION,
        message: makeErrorResponse(payload.id, makeError('SIZE_LIMIT', 'Request exceeds maximum size limit')),
      },
      window.location.origin,
    );
    return;
  }

  try {
    ensurePort().postMessage(payload);
  } catch {
    // MV3 service worker may have suspended; clear stale port and retry once cleanly.
    pagePort = null;
    try {
      ensurePort().postMessage(payload);
    } catch (retryErr) {
      window.postMessage(
        {
          channel: WINDOW_CHANNEL,
          direction: 'ext-to-page',
          protocol: PROTOCOL_VERSION,
          message: makeErrorResponse(
            payload.id,
            makeError('DISCONNECTED', retryErr instanceof Error ? retryErr.message : 'Extension disconnected', true),
          ),
        },
        window.location.origin,
      );
    }
  }
});

window.addEventListener('beforeunload', () => {
  if (pagePort) {
    for (const runId of activeRunIds) {
      try {
        pagePort.postMessage(makeRequest(`cancel_${runId}`, 'run.cancel', { runId }));
      } catch {
        // Ignore errors while unloading.
      }
    }
    pagePort.disconnect();
    pagePort = null;
  }
  activeRunIds.clear();
});
