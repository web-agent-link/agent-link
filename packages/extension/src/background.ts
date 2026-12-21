import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  isResponseEnvelope,
  makeRequest,
  type RiskFinding,
} from '@web-agent-link/protocol';
import { createTsCoreEngine, decodeBase64Strict, decodeUtf8Fatal } from '@web-agent-link/core-engine';
import { BridgeRouter, type RoutePort } from './core/bridge-router.js';
import { isAllowedWebOrigin, normalizeOrigin, type ConsentMap } from './core/consent.js';
import {
  appendAuditEntry,
  redactMcpForReview,
  skillHasExecutableScripts,
  type AuditLogEntry,
  type McpApprovalDecision,
  type McpApprovalPayload,
  type RedactedMcpReview,
  type SkillApprovalDecision,
  type SkillApprovalPayload,
} from './core/approval.js';
import { formatHostErrorBanner } from './core/errors.js';

const CONSENT_STORAGE_KEY = 'agentlink.consents.v1';
const AUDIT_STORAGE_KEY = 'agentlink.audit.v1';
const EXT_VERSION = '0.1.0';
const coreEngine = createTsCoreEngine();
let lastHostError: string | null = null;
let approvalSeq = 0;

interface PendingSkillReview {
  kind: 'skill';
  id: string;
  origin: string;
  skillId: string;
  version: string;
  agentId: string;
  requestedScope: string;
  sha256: string;
  files: Array<{ path: string; sizeBytes: number }>;
  skillMdPreview: string;
  hasScripts: boolean;
  findings: RiskFinding[];
  errors: string[];
  windowId?: number;
  resolve: (decision: SkillApprovalDecision) => void;
}

interface PendingMcpReview {
  kind: 'mcp';
  id: string;
  origin: string;
  review: RedactedMcpReview;
  errors: string[];
  windowId?: number;
  resolve: (decision: McpApprovalDecision) => void;
}

type PendingReview = PendingSkillReview | PendingMcpReview;
const pendingReviews = new Map<string, PendingReview>();

async function readConsents(): Promise<ConsentMap> {
  const res = await chrome.storage.local.get(CONSENT_STORAGE_KEY);
  const val = res[CONSENT_STORAGE_KEY];
  return typeof val === 'object' && val !== null ? (val as ConsentMap) : {};
}

async function readAudit(): Promise<AuditLogEntry[]> {
  const res = await chrome.storage.local.get(AUDIT_STORAGE_KEY);
  const val = res[AUDIT_STORAGE_KEY];
  return Array.isArray(val) ? (val as AuditLogEntry[]) : [];
}

async function recordAudit(entry: AuditLogEntry): Promise<void> {
  const existing = await readAudit();
  await chrome.storage.local.set({ [AUDIT_STORAGE_KEY]: appendAuditEntry(existing, entry) });
}

async function setConsent(origin: string, approved: boolean): Promise<ConsentMap> {
  const norm = normalizeOrigin(origin);
  if (!norm || !isAllowedWebOrigin(norm)) {
    throw new Error(`Origin not allowed: ${origin}`);
  }
  const map = await readConsents();
  map[norm] = { origin: norm, approved, updatedAt: Date.now() };
  await chrome.storage.local.set({ [CONSENT_STORAGE_KEY]: map });
  if (!approved) router.revokeOrigin(norm);
  void recordAudit({
    timestamp: new Date().toISOString(),
    origin: norm,
    action: 'consent',
    target: norm,
    outcome: approved ? 'approved' : 'denied',
  });
  return map;
}

async function revokeConsent(origin: string): Promise<ConsentMap> {
  const norm = normalizeOrigin(origin);
  const map = await readConsents();
  if (norm) {
    delete map[norm];
    router.revokeOrigin(norm);
    void recordAudit({
      timestamp: new Date().toISOString(),
      origin: norm,
      action: 'consent',
      target: norm,
      outcome: 'denied',
      detail: 'Revoked by user',
    });
  }
  await chrome.storage.local.set({ [CONSENT_STORAGE_KEY]: map });
  return map;
}

function openConsentWindow(origin: string): void {
  const url = `${chrome.runtime.getURL('consent.html')}?origin=${encodeURIComponent(origin)}`;
  void chrome.windows.create({ url, type: 'popup', width: 420, height: 280, focused: true });
}

function nextApprovalId(): string {
  approvalSeq += 1;
  return `rev_${Date.now().toString(36)}_${approvalSeq}`;
}

async function requestSkillApproval(origin: string, payload: SkillApprovalPayload): Promise<SkillApprovalDecision> {
  const validation = await coreEngine.validateSkillBundle(payload.bundle);
  let computedDigest = payload.bundle.sha256;
  try {
    computedDigest = await coreEngine.computeBundleDigest(payload.bundle.files);
  } catch {
    // Keep provided digest if files fail decoding; validation errors will surface loudly.
  }

  let skillMdPreview = '';
  const files = payload.bundle.files.map((f) => {
    let sizeBytes = 0;
    try {
      const bytes = decodeBase64Strict(f.contentBase64);
      sizeBytes = bytes.byteLength;
      if (f.path === 'SKILL.md') {
        skillMdPreview = decodeUtf8Fatal(bytes).slice(0, 2000);
      }
    } catch {
      sizeBytes = 0;
    }
    return { path: f.path, sizeBytes };
  });

  const id = nextApprovalId();
  return new Promise<SkillApprovalDecision>((resolve) => {
    const entry: PendingSkillReview = {
      kind: 'skill',
      id,
      origin,
      skillId: payload.bundle.id,
      version: payload.bundle.version,
      agentId: payload.agentId ?? 'claude',
      requestedScope: payload.bundle.scope,
      sha256: computedDigest,
      files,
      skillMdPreview,
      hasScripts: skillHasExecutableScripts(payload.bundle),
      findings: validation.findings,
      errors: validation.errors,
      resolve,
    };
    pendingReviews.set(id, entry);

    const url = `${chrome.runtime.getURL('review-skill.html')}?id=${encodeURIComponent(id)}`;
    void chrome.windows.create({ url, type: 'popup', width: 520, height: 640, focused: true }).then((win) => {
      entry.windowId = win.id;
    });
  });
}

async function requestMcpApproval(origin: string, payload: McpApprovalPayload): Promise<McpApprovalDecision> {
  const validation = coreEngine.validateMcpSpec(payload.spec);
  const review = redactMcpForReview(payload, validation.findings);
  const id = nextApprovalId();

  return new Promise<McpApprovalDecision>((resolve) => {
    const entry: PendingMcpReview = {
      kind: 'mcp',
      id,
      origin,
      review,
      errors: validation.errors,
      resolve,
    };
    pendingReviews.set(id, entry);

    const url = `${chrome.runtime.getURL('review-mcp.html')}?id=${encodeURIComponent(id)}`;
    void chrome.windows.create({ url, type: 'popup', width: 480, height: 540, focused: true }).then((win) => {
      entry.windowId = win.id;
    });
  });
}

// Closing a review window without clicking Allow resolves as declined/cancelled.
chrome.windows.onRemoved.addListener((closedWindowId) => {
  for (const [id, entry] of pendingReviews.entries()) {
    if (entry.windowId === closedWindowId) {
      pendingReviews.delete(id);
      if (entry.kind === 'skill') {
        entry.resolve({ approved: false });
      } else {
        entry.resolve({ approved: false });
      }
    }
  }
});

const router = new BridgeRouter({
  extensionVersion: EXT_VERSION,
  getConsents: readConsents,
  getLastHostError: () => lastHostError,
  setLastHostError: (err) => {
    lastHostError = err;
  },
  onConsentRequested: (origin) => openConsentWindow(origin),
  requestSkillApproval,
  requestMcpApproval,
  onAudit: (entry) => {
    void recordAudit(entry);
  },
  connectNative: (callbacks) => {
    try {
      const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      port.onMessage.addListener((raw) => callbacks.onMessage(raw));
      port.onDisconnect.addListener(() => {
        callbacks.onDisconnect(chrome.runtime.lastError?.message ?? 'Native host disconnected');
      });
      return port;
    } catch (err) {
      lastHostError = err instanceof Error ? err.message : String(err);
      return null;
    }
  },
});

function senderOrigin(port: chrome.runtime.Port): string | null {
  if (port.sender?.origin) return normalizeOrigin(port.sender.origin);
  if (port.sender?.url) return normalizeOrigin(port.sender.url);
  if (port.sender?.tab?.url) return normalizeOrigin(port.sender.tab.url);
  return null;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'agentlink-page-bridge') return;

  const wrapped: RoutePort = {
    origin: senderOrigin(port),
    postMessage: (msg) => port.postMessage(msg),
    disconnect: () => port.disconnect(),
  };

  router.registerPort(wrapped);
  port.onMessage.addListener((raw) => {
    void router.handlePageMessage(wrapped, raw);
  });
  port.onDisconnect.addListener(() => {
    router.unregisterPort(wrapped);
  });
});

chrome.runtime.onMessage.addListener((raw, _sender, sendResponse) => {
  const msg = raw as {
    type?: string;
    id?: string;
    origin?: string;
    approved?: boolean;
    decision?: SkillApprovalDecision | McpApprovalDecision;
    scope?: string;
    agentId?: string;
    name?: string;
  };

  if (msg?.type === 'review.get' && msg.id) {
    const entry = pendingReviews.get(msg.id);
    if (!entry) {
      sendResponse({ ok: false, error: 'Review request expired or already handled.' });
      return false;
    }
    const { resolve: _r, windowId: _w, ...safeData } = entry;
    sendResponse({ ok: true, data: safeData });
    return false;
  }

  if (msg?.type === 'review.decide' && msg.id && msg.decision) {
    const entry = pendingReviews.get(msg.id);
    if (entry) {
      pendingReviews.delete(msg.id);
      if (entry.kind === 'skill') {
        entry.resolve(msg.decision as SkillApprovalDecision);
      } else {
        entry.resolve(msg.decision as McpApprovalDecision);
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'popup.state') {
    void (async () => {
      const consents = await readConsents();
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeOrigin = activeTab?.url ? normalizeOrigin(activeTab.url) : null;

      let agents: unknown[] = [];
      let hostStatus: 'connected' | 'idle' | 'missing' | 'mismatch' = router.isHostConnected ? 'connected' : 'idle';
      let errorBanner = null;

      const healthResp = await router.sendInternal(makeRequest(`popup_h_${Date.now()}`, 'health'), 3_500);
      if (isResponseEnvelope(healthResp) && healthResp.ok && healthResp.data && typeof healthResp.data === 'object') {
        const health = healthResp.data as { protocol?: string };
        if (health.protocol && health.protocol !== PROTOCOL_VERSION) {
          hostStatus = 'mismatch';
          errorBanner = formatHostErrorBanner(
            'PROTOCOL_MISMATCH',
            `Expected protocol ${PROTOCOL_VERSION}, host reported ${health.protocol}.`,
          );
        } else {
          hostStatus = 'connected';
          const probe = await router.sendInternal(makeRequest(`popup_${Date.now()}`, 'agents.list'), 3_500);
          if (isResponseEnvelope(probe) && probe.ok && probe.data && typeof probe.data === 'object' && 'agents' in probe.data) {
            agents = (probe.data as { agents: unknown[] }).agents;
          }
        }
      } else if (isResponseEnvelope(healthResp) && !healthResp.ok) {
        if (healthResp.error?.code === 'HOST_MISSING') {
          hostStatus = 'missing';
        }
        errorBanner = formatHostErrorBanner(healthResp.error?.code ?? 'EXEC_FAILED', healthResp.error?.message);
      }

      sendResponse({
        ok: true,
        protocol: PROTOCOL_VERSION,
        extensionVersion: EXT_VERSION,
        hostStatus,
        errorBanner,
        lastHostError,
        activeOrigin,
        agents,
        consents: Object.values(consents),
      });
    })();
    return true;
  }

  if (msg?.type === 'popup.installed') {
    void (async () => {
      const [skillsResp, mcpResp] = await Promise.all([
        router.sendInternal(makeRequest(`p_sk_${Date.now()}`, 'skills.list'), 3_500),
        router.sendInternal(makeRequest(`p_mcp_${Date.now()}`, 'mcp.list'), 3_500),
      ]);
      const skillsOk = isResponseEnvelope(skillsResp) && skillsResp.ok;
      const mcpOk = isResponseEnvelope(mcpResp) && mcpResp.ok;
      const skills =
        skillsOk && skillsResp.data && typeof skillsResp.data === 'object' && 'skills' in skillsResp.data
          ? (skillsResp.data as { skills: unknown[] }).skills
          : [];
      const servers =
        mcpOk && mcpResp.data && typeof mcpResp.data === 'object' && 'servers' in mcpResp.data
          ? (mcpResp.data as { servers: unknown[] }).servers
          : [];
      const errorBanner =
        !skillsOk && isResponseEnvelope(skillsResp) && skillsResp.error
          ? formatHostErrorBanner(skillsResp.error.code, skillsResp.error.message)
          : !mcpOk && isResponseEnvelope(mcpResp) && mcpResp.error
            ? formatHostErrorBanner(mcpResp.error.code, mcpResp.error.message)
            : null;
      sendResponse({ ok: true, skills, servers, errorBanner });
    })();
    return true;
  }

  if (msg?.type === 'popup.removeSkill' && msg.id) {
    void (async () => {
      const res = await router.sendInternal(
        makeRequest(`p_rm_sk_${Date.now()}`, 'skills.remove', {
          id: msg.id,
          scope: msg.scope,
          agentId: msg.agentId,
        }),
        4_000,
      );
      const ok = isResponseEnvelope(res) && res.ok;
      void recordAudit({
        timestamp: new Date().toISOString(),
        origin: 'extension://popup',
        action: 'skills.remove',
        target: msg.id!,
        outcome: ok ? 'approved' : 'error',
      });
      sendResponse({ ok });
    })();
    return true;
  }

  if (msg?.type === 'popup.removeMcp' && msg.name) {
    void (async () => {
      const res = await router.sendInternal(
        makeRequest(`p_rm_mcp_${Date.now()}`, 'mcp.remove', {
          name: msg.name,
          scope: msg.scope,
          agentId: msg.agentId,
        }),
        4_000,
      );
      const ok = isResponseEnvelope(res) && res.ok;
      void recordAudit({
        timestamp: new Date().toISOString(),
        origin: 'extension://popup',
        action: 'mcp.remove',
        target: msg.name!,
        outcome: ok ? 'approved' : 'error',
      });
      sendResponse({ ok });
    })();
    return true;
  }

  if (msg?.type === 'popup.audit') {
    void (async () => {
      const entries = await readAudit();
      sendResponse({ ok: true, entries });
    })();
    return true;
  }

  if (msg?.type === 'popup.setConsent' && msg.origin) {
    void (async () => {
      try {
        const consents = await setConsent(msg.origin!, Boolean(msg.approved));
        sendResponse({ ok: true, consents: Object.values(consents) });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }

  if (msg?.type === 'popup.revokeConsent' && msg.origin) {
    void (async () => {
      const consents = await revokeConsent(msg.origin!);
      sendResponse({ ok: true, consents: Object.values(consents) });
    })();
    return true;
  }

  return false;
});
