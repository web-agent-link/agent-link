interface DetectedAgentItem {
  id: string;
  label: string;
  version: string | null;
  available: boolean;
}

interface ErrorBannerData {
  severity: 'warn' | 'err';
  title: string;
  detail: string;
  retryable: boolean;
}

interface CacheStatsItem {
  origin: string;
  entryCount: number;
  secretCount: number;
  totalBytes: number;
  nextExpiresAt: number | null;
}

interface HostHealthCounts {
  activeRuns?: number;
  queuedRuns?: number;
  warmWorkers?: number;
  maxConcurrentRuns?: number;
  maxWarmWorkers?: number;
}

interface PopupState {
  ok: boolean;
  extensionVersion: string;
  hostStatus: 'connected' | 'idle' | 'missing' | 'mismatch';
  hostHealth?: HostHealthCounts | null;
  errorBanner?: ErrorBannerData | null;
  lastHostError: string | null;
  activeOrigin: string | null;
  agents: DetectedAgentItem[];
  consents: Array<{ origin: string; approved: boolean; updatedAt: number }>;
  cacheStats?: CacheStatsItem[];
}

interface LockedSkillItem {
  id: string;
  version: string;
  scope: string;
  agentId: string;
  sha256: string;
}

interface LockedMcpItem {
  name: string;
  scope: string;
  agentId: string;
  transport: string;
  url?: string;
  headerKeys: string[];
}

interface AuditEntry {
  timestamp: string;
  origin: string;
  action: string;
  target: string;
  outcome: string;
  detail?: string;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

let activeLoads = 0;
const loadedTabs = new Set<'status' | 'installed' | 'audit'>();

function beginLoad(): void {
  activeLoads += 1;
  const bar = document.getElementById('progress-bar');
  if (bar) {
    bar.classList.add('active');
    bar.setAttribute('aria-hidden', 'false');
  }
}

function endLoad(): void {
  activeLoads = Math.max(0, activeLoads - 1);
  if (activeLoads === 0) {
    const bar = document.getElementById('progress-bar');
    if (bar) {
      bar.classList.remove('active');
      bar.setAttribute('aria-hidden', 'true');
    }
  }
}

function setButtonLoading(btn: HTMLButtonElement, loading: boolean, label?: string): () => void {
  const prevNodes = Array.from(btn.childNodes);
  const prevDisabled = btn.disabled;
  if (loading) {
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.setAttribute('aria-busy', 'true');
    const spinner = el('span', 'btn-spinner');
    spinner.setAttribute('aria-hidden', 'true');
    btn.replaceChildren(spinner, document.createTextNode(label ?? btn.textContent ?? ''));
  }
  return () => {
    btn.disabled = prevDisabled;
    btn.classList.remove('is-loading');
    btn.removeAttribute('aria-busy');
    btn.replaceChildren(...prevNodes);
  };
}

function renderSkeletonRows(container: HTMLElement, count = 2, asListItem = false): void {
  container.replaceChildren();
  const widths = ['w-lg', 'w-md', 'w-sm'];
  for (let i = 0; i < count; i++) {
    const group = el('div', 'skeleton-group');
    group.appendChild(el('div', `skeleton-line ${widths[i % widths.length]}`));
    if (asListItem) {
      const li = el('li');
      li.appendChild(group);
      container.appendChild(li);
    } else {
      container.appendChild(group);
    }
  }
}

function renderBanner(banner: ErrorBannerData | null | undefined, onRetry: (btn: HTMLButtonElement) => void): void {
  const box = document.getElementById('error-banner')!;
  if (!banner) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.className = `banner-slot ${banner.severity === 'err' ? 'err-box' : 'warn-box'}`;
  box.replaceChildren();
  const row = el('div', 'row');
  row.appendChild(el('strong', undefined, banner.title));
  if (banner.retryable) {
    const retry = el('button', 'outlined sm', 'Retry');
    retry.type = 'button';
    retry.addEventListener('click', () => onRetry(retry));
    row.appendChild(retry);
  }
  box.appendChild(row);
  box.appendChild(el('div', 'alert-detail', banner.detail));
}

function detectOsLabel(): { label: string; asset: string } {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('win')) return { label: 'Windows', asset: 'AgentLink-Setup-x64.exe' };
  if (ua.includes('mac')) return { label: 'macOS', asset: 'AgentLink-macOS.pkg' };
  return { label: 'Linux', asset: 'agentlink-linux-install.tar.gz' };
}

function renderHelperCta(show: boolean): void {
  const cta = document.getElementById('helper-cta')!;
  if (!show) {
    cta.hidden = true;
    cta.replaceChildren();
    return;
  }
  const os = detectOsLabel();
  cta.hidden = false;
  cta.replaceChildren();
  cta.appendChild(el('h2', undefined, `One-Time Setup (${os.label})`));
  cta.appendChild(
    el(
      'div',
      'kv',
      'Download and run the lightweight AgentLink Helper (no admin password, no background service).',
    ),
  );
  const row = el('div', 'cta-actions');
  const dl = el('button', 'primary', `Download ${os.asset}`);
  dl.type = 'button';
  dl.addEventListener('click', () => {
    window.open('https://github.com/web-agent-link/agent-link/releases/latest', '_blank', 'noopener,noreferrer');
  });
  const checkAgain = el('button', 'outlined', 'Check Again');
  checkAgain.type = 'button';
  checkAgain.addEventListener('click', () => {
    const restore = setButtonLoading(checkAgain, true, 'Checking…');
    refreshStatus(restore);
  });
  row.appendChild(dl);
  row.appendChild(checkAgain);
  cta.appendChild(row);

  const dev = document.createElement('details');
  dev.appendChild(el('summary', undefined, 'For Developers (CLI)'));
  dev.appendChild(el('pre', 'preview', 'npm run register:dev -w @web-agent-link/native-host -- <extension-id>'));
  cta.appendChild(dev);
}

function renderStatus(state: PopupState): void {
  renderBanner(state.errorBanner, (retryBtn) => {
    const restore = setButtonLoading(retryBtn, true, 'Retrying…');
    refreshStatus(restore);
  });
  renderHelperCta(state.hostStatus === 'missing');
  const metricsBox = document.getElementById('runtime-metrics');
  if (metricsBox) {
    if (state.hostStatus === 'connected' && state.hostHealth) {
      const h = state.hostHealth;
      const activeText = h.maxConcurrentRuns ? `${h.activeRuns ?? 0}/${h.maxConcurrentRuns}` : `${h.activeRuns ?? 0}`;
      const warmText = h.maxWarmWorkers !== undefined ? `${h.warmWorkers ?? 0}/${h.maxWarmWorkers}` : `${h.warmWorkers ?? 0}`;
      metricsBox.hidden = false;
      metricsBox.replaceChildren();
      metricsBox.appendChild(el('h2', undefined, 'Host Runtime'));
      const row = el('div', 'row');
      row.appendChild(el('span', 'badge', `Active ${activeText}`));
      row.appendChild(el('span', 'badge', `Queued ${h.queuedRuns ?? 0}`));
      row.appendChild(el('span', 'badge ok', `Warm ${warmText}`));
      metricsBox.appendChild(row);
    } else {
      metricsBox.hidden = true;
      metricsBox.replaceChildren();
    }
  }
  const badge = document.getElementById('host-badge')!;
  if (state.hostStatus === 'connected') {
    badge.textContent = 'Host Active';
    badge.className = 'badge ok';
  } else if (state.hostStatus === 'missing') {
    badge.textContent = 'Helper Not Installed';
    badge.className = 'badge warn';
  } else if (state.hostStatus === 'mismatch') {
    badge.textContent = 'Update Required';
    badge.className = 'badge err';
  } else {
    badge.textContent = 'Idle / Ready';
    badge.className = 'badge';
  }

  const activeBox = document.getElementById('active-site')!;
  activeBox.replaceChildren();
  activeBox.appendChild(el('h2', undefined, 'Current Site'));

  if (!state.activeOrigin) {
    activeBox.appendChild(el('div', 'empty', 'Open an HTTP(S) web app tab to connect.'));
  } else {
    const existing = state.consents.find((c) => c.origin === state.activeOrigin);
    const row = el('div', 'row');
    row.appendChild(el('span', 'origin', state.activeOrigin));

    const btn = el(
      'button',
      existing?.approved ? 'danger sm' : 'primary sm',
      existing?.approved ? 'Revoke' : 'Allow',
    );
    btn.type = 'button';
    btn.addEventListener('click', () => {
      const restore = setButtonLoading(btn, true, existing?.approved ? 'Revoking…' : 'Allowing…');
      beginLoad();
      const msg = existing?.approved
        ? { type: 'popup.revokeConsent', origin: state.activeOrigin }
        : { type: 'popup.setConsent', origin: state.activeOrigin, approved: true };
      chrome.runtime.sendMessage(msg, () => {
        endLoad();
        refreshStatus(restore);
      });
    });
    row.appendChild(btn);
    activeBox.appendChild(row);
  }

  const agentList = document.getElementById('agent-list')!;
  agentList.replaceChildren();
  if (state.hostStatus === 'missing') {
    agentList.appendChild(el('li', 'empty', 'Install/register the AgentLink helper to detect local CLIs.'));
  } else if (!state.agents.length) {
    agentList.appendChild(el('li', 'empty', 'No local agents detected.'));
  } else {
    for (const agent of state.agents) {
      const li = el('li', 'row');
      li.appendChild(el('span', undefined, agent.label));
      li.appendChild(el('span', 'badge ok', agent.version ?? 'Installed'));
      agentList.appendChild(li);
    }
  }

  const list = document.getElementById('consent-list')!;
  list.replaceChildren();
  const approved = state.consents.filter((c) => c.approved);
  const statsByOrigin = new Map((state.cacheStats ?? []).map((s) => [s.origin, s]));
  if (!approved.length) {
    list.appendChild(el('li', 'empty', 'No websites approved yet.'));
  } else {
    for (const item of approved) {
      const li = el('li');
      const top = el('div', 'row');
      top.appendChild(el('span', 'origin', item.origin));
      const controls = el('div', 'row');
      const stats = statsByOrigin.get(item.origin);
      if (stats && stats.entryCount > 0) {
        const clearBtn = el('button', 'outlined sm', 'Clear cache');
        clearBtn.type = 'button';
        clearBtn.addEventListener('click', () => {
          const restore = setButtonLoading(clearBtn, true, 'Clearing…');
          beginLoad();
          chrome.runtime.sendMessage({ type: 'popup.clearCache', origin: item.origin }, () => {
            endLoad();
            refreshStatus(restore);
          });
        });
        controls.appendChild(clearBtn);
      }
      const revoke = el('button', 'danger sm', 'Revoke');
      revoke.type = 'button';
      revoke.addEventListener('click', () => {
        const restore = setButtonLoading(revoke, true, 'Revoking…');
        beginLoad();
        chrome.runtime.sendMessage({ type: 'popup.revokeConsent', origin: item.origin }, () => {
          endLoad();
          refreshStatus(restore);
        });
      });
      controls.appendChild(revoke);
      top.appendChild(controls);
      li.appendChild(top);
      if (stats && stats.entryCount > 0) {
        const kb = Math.max(0.1, stats.totalBytes / 1024).toFixed(1);
        const daysLeft = stats.nextExpiresAt
          ? Math.max(1, Math.ceil((stats.nextExpiresAt - Date.now()) / (24 * 60 * 60 * 1000)))
          : null;
        const encryptedSuffix = stats.secretCount > 0 ? ` (${stats.secretCount} encrypted)` : '';
        const meta = `${stats.entryCount} cached item(s)${encryptedSuffix} · ${kb} KB${daysLeft ? ` · next expiry in ${daysLeft}d` : ''}`;
        li.appendChild(el('div', 'list-meta', meta));
      }
      list.appendChild(li);
    }
  }
}

function refreshStatus(onDone?: () => void): void {
  if (!loadedTabs.has('status')) {
    const activeBox = document.getElementById('active-site')!;
    activeBox.replaceChildren(el('h2', undefined, 'Current Site'));
    const skel = el('div');
    renderSkeletonRows(skel, 1);
    activeBox.appendChild(skel);
    renderSkeletonRows(document.getElementById('agent-list')!, 2, true);
    renderSkeletonRows(document.getElementById('consent-list')!, 1, true);
  }
  beginLoad();
  chrome.runtime.sendMessage({ type: 'popup.state' }, (resp) => {
    endLoad();
    loadedTabs.add('status');
    if (resp && typeof resp === 'object' && 'ok' in resp) {
      renderStatus(resp as PopupState);
    }
    onDone?.();
  });
}

function refreshInstalled(onDone?: () => void): void {
  if (!loadedTabs.has('installed')) {
    renderSkeletonRows(document.getElementById('installed-skills')!, 2, true);
    renderSkeletonRows(document.getElementById('installed-mcp')!, 2, true);
  }
  beginLoad();
  chrome.runtime.sendMessage({ type: 'popup.installed' }, (resp) => {
    endLoad();
    loadedTabs.add('installed');
    const r = resp as {
      ok?: boolean;
      skills?: LockedSkillItem[];
      servers?: LockedMcpItem[];
      errorBanner?: ErrorBannerData | null;
    };
    renderBanner(r?.errorBanner, (retryBtn) => {
      const restore = setButtonLoading(retryBtn, true, 'Retrying…');
      refreshInstalled(restore);
    });
    const skillsList = document.getElementById('installed-skills')!;
    skillsList.replaceChildren();
    const skills = r?.skills ?? [];
    if (!skills.length) {
      skillsList.appendChild(el('li', 'empty', 'No bridge-managed skills installed.'));
    } else {
      for (const s of skills) {
        const li = el('li', 'row');
        li.appendChild(el('span', 'origin', `${s.id} [${s.agentId}/${s.scope}] ${s.sha256.slice(0, 8)}`));
        const rm = el('button', 'danger sm', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', () => {
          const restore = setButtonLoading(rm, true, 'Removing…');
          beginLoad();
          chrome.runtime.sendMessage(
            { type: 'popup.removeSkill', id: s.id, scope: s.scope, agentId: s.agentId },
            () => {
              endLoad();
              refreshInstalled(restore);
            },
          );
        });
        li.appendChild(rm);
        skillsList.appendChild(li);
      }
    }

    const mcpList = document.getElementById('installed-mcp')!;
    mcpList.replaceChildren();
    const servers = r?.servers ?? [];
    if (!servers.length) {
      mcpList.appendChild(el('li', 'empty', 'No bridge-managed MCP servers registered.'));
    } else {
      for (const m of servers) {
        const li = el('li', 'row');
        const info = `${m.name} [${m.transport}/${m.scope}]${m.headerKeys.length ? ` headers:${m.headerKeys.join(',')}` : ''}`;
        li.appendChild(el('span', 'origin', info));
        const rm = el('button', 'danger sm', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', () => {
          const restore = setButtonLoading(rm, true, 'Removing…');
          beginLoad();
          chrome.runtime.sendMessage(
            { type: 'popup.removeMcp', name: m.name, scope: m.scope, agentId: m.agentId },
            () => {
              endLoad();
              refreshInstalled(restore);
            },
          );
        });
        li.appendChild(rm);
        mcpList.appendChild(li);
      }
    }
    onDone?.();
  });
}

function refreshAudit(): void {
  if (!loadedTabs.has('audit')) {
    renderSkeletonRows(document.getElementById('audit-list')!, 3, true);
  }
  beginLoad();
  chrome.runtime.sendMessage({ type: 'popup.audit' }, (resp) => {
    endLoad();
    loadedTabs.add('audit');
    const r = resp as { ok?: boolean; entries?: AuditEntry[] };
    const list = document.getElementById('audit-list')!;
    list.replaceChildren();
    const entries = r?.entries ?? [];
    if (!entries.length) {
      list.appendChild(el('li', 'empty', 'No recent security actions recorded.'));
      return;
    }
    for (const e of entries) {
      const li = el('li');
      const cls = e.outcome === 'approved' ? 'badge ok' : e.outcome === 'error' ? 'badge err' : 'badge warn';
      const top = el('div', 'row');
      top.appendChild(el('span', 'origin', `${e.action}: ${e.target}`));
      top.appendChild(el('span', cls, e.outcome));
      li.appendChild(top);
      li.appendChild(el('div', 'list-meta', `${e.origin} • ${new Date(e.timestamp).toLocaleTimeString()}${e.detail ? ` • ${e.detail}` : ''}`));
      list.appendChild(li);
    }
  });
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab!;
    for (const b of document.querySelectorAll('.tab')) {
      b.classList.remove('active');
      b.setAttribute('aria-selected', 'false');
    }
    btn.classList.add('active');
    btn.setAttribute('aria-selected', 'true');
    for (const panel of document.querySelectorAll<HTMLElement>('.tab-panel')) {
      panel.hidden = panel.id !== `tab-${target}`;
    }
    if (target === 'status') refreshStatus();
    if (target === 'installed') refreshInstalled();
    if (target === 'audit') refreshAudit();
  });
}

refreshStatus();
