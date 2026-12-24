import {
  MAX_INBOUND_FRAME_BYTES,
  PROTOCOL_VERSION,
  WINDOW_CHANNEL,
  isPortInitMessage,
  isRequestEnvelope,
  isResponseEnvelope,
  isWindowMessage,
  makeError,
  makeErrorResponse,
  makeRequest,
} from '@web-agent-link/protocol';
import { ContentRunTracker, estimateJsonByteLength } from './core/content-state.js';

const PORT_NAME = 'agentlink-page-bridge';

let pagePort: chrome.runtime.Port | null = null;
const tracker = new ContentRunTracker();
const clientPorts = new Set<MessagePort>();
const replyPortsByReqId = new Map<string, MessagePort>();

function getMessageId(message: unknown): string | null {
  return typeof message === 'object' && message !== null && 'id' in message && typeof message.id === 'string'
    ? message.id
    : null;
}

function sendToPage(message: unknown, explicitPort?: MessagePort): void {
  const msgId = getMessageId(message);
  const targetPort = explicitPort ?? (msgId ? replyPortsByReqId.get(msgId) : undefined);

  if (targetPort) {
    try {
      targetPort.postMessage(message);
      if (msgId && isResponseEnvelope(message)) {
        replyPortsByReqId.delete(msgId);
      }
      return;
    } catch {
      if (msgId) replyPortsByReqId.delete(msgId);
      clientPorts.delete(targetPort);
    }
  }

  window.postMessage(
    {
      channel: WINDOW_CHANNEL,
      direction: 'ext-to-page',
      protocol: PROTOCOL_VERSION,
      message,
    },
    window.location.origin,
  );
  if (msgId && isResponseEnvelope(message)) {
    replyPortsByReqId.delete(msgId);
  }
}

function ensurePort(): chrome.runtime.Port {
  if (pagePort) return pagePort;
  const port = chrome.runtime.connect({ name: PORT_NAME });
  port.onMessage.addListener((msg) => {
    tracker.observeInbound(msg);
    sendToPage(msg);
  });
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? 'Extension background disconnected';
    pagePort = null;
    for (const reqId of tracker.drainOnDisconnect()) {
      sendToPage(makeErrorResponse(reqId, makeError('DISCONNECTED', reason, true)));
    }
    replyPortsByReqId.clear();
  });
  pagePort = port;
  return port;
}

function handlePageRequest(payload: unknown, replyPort?: MessagePort): void {
  if (!isRequestEnvelope(payload)) {
    const id = getMessageId(payload) ?? 'unknown';
    sendToPage(makeErrorResponse(id, makeError('INVALID_REQUEST', 'Malformed AgentLink request')), replyPort);
    return;
  }

  const approxBytes = estimateJsonByteLength(payload, MAX_INBOUND_FRAME_BYTES);
  if (approxBytes > MAX_INBOUND_FRAME_BYTES) {
    sendToPage(makeErrorResponse(payload.id, makeError('SIZE_LIMIT', 'Request exceeds maximum size limit')), replyPort);
    return;
  }

  if (replyPort) {
    replyPortsByReqId.set(payload.id, replyPort);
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
      replyPortsByReqId.delete(payload.id);
      sendToPage(
        makeErrorResponse(
          payload.id,
          makeError('DISCONNECTED', retryErr instanceof Error ? retryErr.message : 'Extension disconnected', true),
        ),
        replyPort,
      );
    }
  }
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return;
  if (event.origin !== window.location.origin) return;

  if (isPortInitMessage(event.data)) {
    const transferred = event.ports?.[0];
    if (!transferred) return;
    clientPorts.add(transferred);
    transferred.onmessage = (portEvent: MessageEvent) => {
      handlePageRequest(portEvent.data, transferred);
    };
    transferred.start?.();
    return;
  }

  if (!isWindowMessage(event.data, 'page-to-ext')) return;
  handlePageRequest(event.data.message);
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
  for (const cp of clientPorts) {
    try {
      cp.close();
    } catch {
      // Ignore close errors during unload.
    }
  }
  clientPorts.clear();
  replyPortsByReqId.clear();
  tracker.clear();
});
