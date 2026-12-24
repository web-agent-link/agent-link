import {
  MAX_INBOUND_FRAME_BYTES,
  PROTOCOL_VERSION,
  WINDOW_CHANNEL,
  isRequestEnvelope,
  isWindowMessage,
  makeError,
  makeErrorResponse,
  makeRequest,
} from '@web-agent-link/protocol';
import { ContentRunTracker, estimateJsonByteLength } from './core/content-state.js';

const PORT_NAME = 'agentlink-page-bridge';

let pagePort: chrome.runtime.Port | null = null;
const tracker = new ContentRunTracker();

function postToPage(message: unknown): void {
  window.postMessage(
    {
      channel: WINDOW_CHANNEL,
      direction: 'ext-to-page',
      protocol: PROTOCOL_VERSION,
      message,
    },
    window.location.origin,
  );
}

function ensurePort(): chrome.runtime.Port {
  if (pagePort) return pagePort;
  const port = chrome.runtime.connect({ name: PORT_NAME });
  port.onMessage.addListener((msg) => {
    tracker.observeInbound(msg);
    postToPage(msg);
  });
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? 'Extension background disconnected';
    pagePort = null;
    for (const reqId of tracker.drainOnDisconnect()) {
      postToPage(makeErrorResponse(reqId, makeError('DISCONNECTED', reason, true)));
    }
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
    postToPage(makeErrorResponse(id, makeError('INVALID_REQUEST', 'Malformed AgentLink request')));
    return;
  }

  const approxBytes = estimateJsonByteLength(payload, MAX_INBOUND_FRAME_BYTES);
  if (approxBytes > MAX_INBOUND_FRAME_BYTES) {
    postToPage(makeErrorResponse(payload.id, makeError('SIZE_LIMIT', 'Request exceeds maximum size limit')));
    return;
  }

  tracker.trackRequest(payload.id);
  try {
    ensurePort().postMessage(payload);
  } catch {
    // MV3 service worker may have suspended; clear stale port and retry once cleanly.
    pagePort = null;
    try {
      ensurePort().postMessage(payload);
    } catch (retryErr) {
      tracker.untrackRequest(payload.id);
      postToPage(
        makeErrorResponse(
          payload.id,
          makeError('DISCONNECTED', retryErr instanceof Error ? retryErr.message : 'Extension disconnected', true),
        ),
      );
    }
  }
});

window.addEventListener('beforeunload', () => {
  if (pagePort) {
    for (const runId of tracker.activeRunIds()) {
      try {
        pagePort.postMessage(makeRequest(`cancel_${runId}`, 'run.cancel', { runId }));
      } catch {
        // Ignore errors while unloading.
      }
    }
    pagePort.disconnect();
    pagePort = null;
  }
  tracker.clear();
});
