import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  isResponseEnvelope,
  makeError,
  makeErrorResponse,
  makeRequest,
  makeResponse,
  type CacheDeleteRequest,
  type CacheGetRequest,
  type CacheGetResult,
  type CacheSetRequest,
  type HostOutboundMessage,
  type RequestEnvelope,
  type RiskFinding,
  type VaultUnwrapKeyResult,
  type VaultWrapKeyResult,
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
import { OriginCacheManager, type OriginCacheMap } from './core/origin-cache.js';
import {
  decryptSecret,
  encodeDekBase64,
  encryptSecret,
  generateDekBytes,
  importDekFromBase64,
  importDekKey,
} from './core/secret-envelope.js';
import { createOriginKeyResolver, generateOriginSaltBase64 } from './core/origin-key.js';

const CONSENT_STORAGE_KEY = 'agentlink.consents.v1';
const AUDIT_STORAGE_KEY = 'agentlink.audit.v1';
const CACHE_STORAGE_KEY = 'agentlink.cache.v1';
const DEKS_STORAGE_KEY = 'agentlink.deks.v1';
const ORIGIN_SALT_STORAGE_KEY = 'agentlink.originSalt.v1';
const EXT_VERSION = '0.2.0';
const coreEngine = createTsCoreEngine();
const originCache = new OriginCacheManager();
const dekMemoryCache = new Map<string, CryptoKey>();
let originSaltLoadPromise: Promise<string> | null = null;
let lastHostError: string | null = null;
let approvalSeq = 0;

function loadOrCreateOriginSalt(): Promise<string> {
  if (originSaltLoadPromise) return originSaltLoadPromise;
  originSaltLoadPromise = (async () => {
    const res = await chrome.storage.local.get(ORIGIN_SALT_STORAGE_KEY);
    const existing = res[ORIGIN_SALT_STORAGE_KEY];
    if (typeof existing === 'string' && existing.length > 0) {
      return existing;
    }
    const created = generateOriginSaltBase64();
    await chrome.storage.local.set({ [ORIGIN_SALT_STORAGE_KEY]: created });
    return created;
  })().catch((err) => {
    originSaltLoadPromise = null;
    throw err;
  });
  return originSaltLoadPromise;
}

const originKeyResolver = createOriginKeyResolver(loadOrCreateOriginSalt);

function enforceTrustedStorageAccess(): void {
  try {
    void chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
  } catch {
    // Some browser versions may not implement setAccessLevel on storage.local.
  }
}

async function readOriginCache(): Promise<OriginCacheMap> {
  const res = await chrome.storage.local.get(CACHE_STORAGE_KEY);
  const val = res[CACHE_STORAGE_KEY];
  return typeof val === 'object' && val !== null ? (val as OriginCacheMap) : {};
}

async function writeOriginCache(map: OriginCacheMap): Promise<void> {
  await chrome.storage.local.set({ [CACHE_STORAGE_KEY]: map });
}

async function sweepOriginCache(): Promise<void> {
  const current = await readOriginCache();
  const { map, removedCount } = originCache.sweepExpired(current);
  if (removedCount > 0) {
    await writeOriginCache(map);
  }
}

async function readWrappedDeks(): Promise<Record<string, string>> {
  const res = await chrome.storage.local.get(DEKS_STORAGE_KEY);
  const val = res[DEKS_STORAGE_KEY];
  return typeof val === 'object' && val !== null ? (val as Record<string, string>) : {};
}

async function writeWrappedDeks(map: Record<string, string>): Promise<void> {
  await chrome.storage.local.set({ [DEKS_STORAGE_KEY]: map });
}

async function deleteOriginDek(origin: string): Promise<void> {
  dekMemoryCache.delete(origin);
  const deks = await readWrappedDeks();
  if (Object.prototype.hasOwnProperty.call(deks, origin)) {
    delete deks[origin];
    await writeWrappedDeks(deks);
  }
}

async function getExistingDek(origin: string): Promise<CryptoKey | null> {
  const cached = dekMemoryCache.get(origin);
  if (cached) return cached;
  const deks = await readWrappedDeks();
  const wrappedKeyBase64 = deks[origin];
  if (!wrappedKeyBase64) return null;

  const unwrapResp = await router.sendInternal(
    makeRequest(`v_uw_${Date.now()}`, 'vault.unwrapKey', { origin, wrappedKeyBase64 }),
    10_000,
  );
  if (!isResponseEnvelope(unwrapResp) || !unwrapResp.ok || !unwrapResp.data) {
    const code = isResponseEnvelope(unwrapResp) && unwrapResp.error ? unwrapResp.error.code : 'KEYSTORE_UNAVAILABLE';
    const message = isResponseEnvelope(unwrapResp) && unwrapResp.error ? unwrapResp.error.message : 'Unable to unwrap origin key';
    throw Object.assign(new Error(message), { code });
  }
  const { keyBase64 } = unwrapResp.data as VaultUnwrapKeyResult;
  const key = await importDekFromBase64(keyBase64);
  dekMemoryCache.set(origin, key);
  return key;
}

async function getOrCreateDek(origin: string): Promise<CryptoKey> {
  const existing = await getExistingDek(origin);
  if (existing) return existing;

  const raw = generateDekBytes();
  try {
    const keyBase64 = encodeDekBase64(raw);
    const wrapResp = await router.sendInternal(
      makeRequest(`v_w_${Date.now()}`, 'vault.wrapKey', { origin, keyBase64 }),
      10_000,
    );
    if (!isResponseEnvelope(wrapResp) || !wrapResp.ok || !wrapResp.data) {
      const code = isResponseEnvelope(wrapResp) && wrapResp.error ? wrapResp.error.code : 'KEYSTORE_UNAVAILABLE';
      const message = isResponseEnvelope(wrapResp) && wrapResp.error ? wrapResp.error.message : 'OS keystore unavailable';
      throw Object.assign(new Error(message), { code });
    }
    const { wrappedKeyBase64 } = wrapResp.data as VaultWrapKeyResult;
    const deks = await readWrappedDeks();
    deks[origin] = wrappedKeyBase64;
    await writeWrappedDeks(deks);

    const key = await importDekKey(raw);
    dekMemoryCache.set(origin, key);
    return key;
  } finally {
    raw.fill(0);
  }
}

async function clearOriginCache(origin: string): Promise<number> {
  const current = await readOriginCache();
  const { map, removedCount } = originCache.clearOrigin(current, origin);
  if (removedCount > 0) {
    await writeOriginCache(map);
  }
  return removedCount;
}

async function handleCacheRequest(origin: string, req: RequestEnvelope): Promise<HostOutboundMessage> {
  try {
    if (req.type === 'cache.get') {
      const payload = (req.payload ?? {}) as Partial<CacheGetRequest>;
      if (!payload.key) {
        return makeErrorResponse(req.id, makeError('INVALID_REQUEST', 'Missing cache key'));
      }
      const current = await readOriginCache();
      const res = originCache.get(current, origin, payload.key);
      if (res.mutated) {
        await writeOriginCache(res.map);
      }
      if (!res.found) {
        return makeResponse<CacheGetResult>(req.id, { found: false });
      }
      if (res.secret) {
        const dek = await getExistingDek(origin);
        if (!dek || !res.envelope) {
          return makeErrorResponse(req.id, makeError('KEYSTORE_UNAVAILABLE', 'Origin decryption key is unavailable'));
        }
        const value = await decryptSecret(dek, origin, payload.key, res.envelope);
        return makeResponse<CacheGetResult>(req.id, {
          found: true,
          value,
          expiresAt: res.expiresAt,
          secret: true,
        });
      }
      return makeResponse<CacheGetResult>(req.id, {
        found: true,
        value: res.value,
        expiresAt: res.expiresAt,
        secret: false,
      });
    }

    if (req.type === 'cache.set') {
      const payload = (req.payload ?? {}) as Partial<CacheSetRequest>;
      if (!payload.key) {
        return makeErrorResponse(req.id, makeError('INVALID_REQUEST', 'Missing cache key'));
      }
      const current = await readOriginCache();
      const isSecret = Boolean(payload.secret);
      if (isSecret) {
        const dek = await getOrCreateDek(origin);
        const envelope = await encryptSecret(dek, origin, payload.key, payload.value);
        const res = originCache.set(current, origin, payload.key, undefined, payload.ttlMs, Date.now(), {
          secret: true,
          envelope,
        });
        await writeOriginCache(res.map);
        void recordAudit({
          timestamp: new Date().toISOString(),
          origin,
          action: 'cache.set',
          target: payload.key,
          outcome: 'approved',
          detail: 'secret=true',
        });
        return makeResponse(req.id, { stored: true, secret: true, expiresAt: res.entry.expiresAt });
      }

      const res = originCache.set(current, origin, payload.key, payload.value, payload.ttlMs);
      await writeOriginCache(res.map);
      void recordAudit({
        timestamp: new Date().toISOString(),
        origin,
        action: 'cache.set',
        target: payload.key,
        outcome: 'approved',
        detail: 'secret=false',
      });
      return makeResponse(req.id, { stored: true, secret: false, expiresAt: res.entry.expiresAt });
    }

    if (req.type === 'cache.delete') {
      const payload = (req.payload ?? {}) as Partial<CacheDeleteRequest>;
      if (!payload.key) {
        return makeErrorResponse(req.id, makeError('INVALID_REQUEST', 'Missing cache key'));
      }
      const current = await readOriginCache();
      const res = originCache.delete(current, origin, payload.key);
      if (res.deleted) {
        await writeOriginCache(res.map);
        void recordAudit({
          timestamp: new Date().toISOString(),
          origin,
          action: 'cache.delete',
          target: payload.key,
          outcome: 'approved',
        });
      }
      return makeResponse(req.id, { deleted: res.deleted });
    }

    if (req.type === 'cache.clear') {
      const removedCount = await clearOriginCache(origin);
      void recordAudit({
        timestamp: new Date().toISOString(),
        origin,
        action: 'cache.clear',
        target: origin,
        outcome: 'approved',
        detail: `Cleared ${removedCount} item(s)`,
      });
      return makeResponse(req.id, { cleared: removedCount });
    }

    return makeErrorResponse(req.id, makeError('UNKNOWN_OP', `Unsupported cache operation '${req.type}'`));
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
        ? err.code
        : 'INVALID_REQUEST';
    const message = err instanceof Error ? err.message : String(err);
    const normalizedCode =
      code === 'KEYSTORE_UNAVAILABLE' || code === 'HOST_MISSING'
        ? 'KEYSTORE_UNAVAILABLE'
        : code === 'ORIGIN_DENIED'
          ? 'ORIGIN_DENIED'
          : code === 'EXEC_FAILED'
            ? 'EXEC_FAILED'
            : 'INVALID_REQUEST';
    return makeErrorResponse(req.id, makeError(normalizedCode, message));
  }
}

enforceTrustedStorageAccess();
chrome.runtime.onInstalled.addListener(() => {
  enforceTrustedStorageAccess();
  void sweepOriginCache();
});
chrome.runtime.onStartup.addListener(() => {
  enforceTrustedStorageAccess();
  void sweepOriginCache();
});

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
  if (!approved) {
    router.revokeOrigin(norm);
    await clearOriginCache(norm);
    await deleteOriginDek(norm);
  }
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
    await clearOriginCache(norm);
    await deleteOriginDek(norm);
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
  getOriginKey: (origin) => originKeyResolver.get(origin),
  onConsentRequested: (origin) => openConsentWindow(origin),
  requestSkillApproval,
  requestMcpApproval,
  handleCacheRequest,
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
      const cache = await readOriginCache();
      const cacheStats = originCache.allStats(cache);
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeOrigin = activeTab?.url ? normalizeOrigin(activeTab.url) : null;

      let agents: unknown[] = [];
      let hostHealth: {
        activeRuns?: number;
        queuedRuns?: number;
        warmWorkers?: number;
        maxConcurrentRuns?: number;
        maxWarmWorkers?: number;
      } | null = null;
      let hostStatus: 'connected' | 'idle' | 'missing' | 'mismatch' = router.isHostConnected ? 'connected' : 'idle';
      let errorBanner = null;

      const healthResp = await router.sendInternal(makeRequest(`popup_h_${Date.now()}`, 'health'), 3_500);
      if (isResponseEnvelope(healthResp) && healthResp.ok && healthResp.data && typeof healthResp.data === 'object') {
        const health = healthResp.data as {
          protocol?: string;
          activeRuns?: number;
          queuedRuns?: number;
          warmWorkers?: number;
          maxConcurrentRuns?: number;
          maxWarmWorkers?: number;
        };
        hostHealth = {
          activeRuns: health.activeRuns ?? 0,
          queuedRuns: health.queuedRuns ?? 0,
          warmWorkers: health.warmWorkers ?? 0,
          maxConcurrentRuns: health.maxConcurrentRuns,
          maxWarmWorkers: health.maxWarmWorkers,
        };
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
        hostHealth,
        errorBanner,
        lastHostError,
        activeOrigin,
        agents,
        consents: Object.values(consents),
        cacheStats,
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

  if (msg?.type === 'popup.clearCache' && msg.origin) {
    void (async () => {
      const norm = normalizeOrigin(msg.origin!);
      const removedCount = norm ? await clearOriginCache(norm) : 0;
      if (norm && removedCount > 0) {
        void recordAudit({
          timestamp: new Date().toISOString(),
          origin: norm,
          action: 'consent',
          target: norm,
          outcome: 'approved',
          detail: `Cleared ${removedCount} cached item(s)`,
        });
      }
      sendResponse({ ok: true, removedCount });
    })();
    return true;
  }

  return false;
});
