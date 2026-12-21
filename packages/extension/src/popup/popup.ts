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

interface PopupState {
  ok: boolean;
  extensionVersion: string;
  hostStatus: 'connected' | 'idle' | 'missing' | 'mismatch';
  errorBanner?: ErrorBannerData | null;
  lastHostError: string | null;
  activeOrigin: string | null;
  agents: DetectedAgentItem[];
  consents: Array<{ origin: string; approved: boolean; updatedAt: number }>;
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

function renderBanner(banner: ErrorBannerData | null | undefined, onRetry: () => void): void {
  const box = document.getElementById('error-banner')!;
  if (!banner) {
    box.style.display = 'none';
    box.replaceChildren();
    return;
  }
  box.style.display = 'block';
  box.className = banner.severity === 'err' ? 'err-box' : 'warn-box';
  box.replaceChildren();
  const row = el('div', 'row');
  row.appendChild(el('strong', undefined, banner.title));
  if (banner.retryable) {
    const retry = el('button', undefined, 'Retry');
    retry.addEventListener('click', onRetry);
    row.appendChild(retry);
  }
  box.appendChild(row);
  box.appendChild(el('div', undefined, banner.detail));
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
    cta.style.display = 'none';
    cta.replaceChildren();
    return;
  }
  const os = detectOsLabel();
  cta.style.display = 'block';
  cta.replaceChildren();
  cta.appendChild(el('h2', undefined, `One-Time Setup (${os.label})`));
  cta.appendChild(
    el(
      'div',
      'kv',
      'Download and run the lightweight AgentLink Helper (no admin password, no background service).',
    ),
  );
  const row = el('div', 'row');
  const dl = el('button', 'primary', `Download ${os.asset}`);
  dl.addEventListener('click', () => {
    window.open('https://github.com/web-agent-link/agent-link/releases/latest', '_blank', 'noopener,noreferrer');
  });
  const checkAgain = el('button', undefined, 'Check Again');
  checkAgain.addEventListener('click', () => refreshStatus());
  row.appendChild(dl);
  row.appendChild(checkAgain);
  cta.appendChild(row);

  const dev = document.createElement('details');
  dev.style.marginTop = '8px';
  dev.appendChild(el('summary', 'empty', 'For Developers (CLI)'));
  dev.appendChild(el('pre', 'preview', 'npm run register:dev -w @web-agent-link/native-host -- <extension-id>'));
  cta.appendChild(dev);
}

function renderStatus(state: PopupState): void {
  renderBanner(state.errorBanner, () => refreshStatus());
  renderHelperCta(state.hostStatus === 'missing');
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
      existing?.approved ? 'danger' : 'primary',
      existing?.approved ? 'Revoke' : 'Allow',
    );
    btn.addEventListener('click', () => {
      const msg = existing?.approved
        ? { type: 'popup.revokeConsent', origin: state.activeOrigin }
        : { type: 'popup.setConsent', origin: state.activeOrigin, approved: true };
      chrome.runtime.sendMessage(msg, () => refreshStatus());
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
  if (!approved.length) {
    list.appendChild(el('li', 'empty', 'No websites approved yet.'));
  } else {
    for (const item of approved) {
      const li = el('li', 'row');
      li.appendChild(el('span', 'origin', item.origin));
      const revoke = el('button', 'danger', 'Revoke');
      revoke.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'popup.revokeConsent', origin: item.origin }, () => refreshStatus());
      });
      li.appendChild(revoke);
      list.appendChild(li);
    }
  }
}

function refreshStatus(): void {
  chrome.runtime.sendMessage({ type: 'popup.state' }, (resp) => {
    if (resp && typeof resp === 'object' && 'ok' in resp) {
      renderStatus(resp as PopupState);
    }
  });
}

function refreshInstalled(): void {
  chrome.runtime.sendMessage({ type: 'popup.installed' }, (resp) => {
    const r = resp as {
      ok?: boolean;
      skills?: LockedSkillItem[];
      servers?: LockedMcpItem[];
      errorBanner?: ErrorBannerData | null;
    };
    renderBanner(r?.errorBanner, () => refreshInstalled());
    const skillsList = document.getElementById('installed-skills')!;
    skillsList.replaceChildren();
    const skills = r?.skills ?? [];
    if (!skills.length) {
      skillsList.appendChild(el('li', 'empty', 'No bridge-managed skills installed.'));
    } else {
      for (const s of skills) {
        const li = el('li', 'row');
        li.appendChild(el('span', 'origin', `${s.id} [${s.agentId}/${s.scope}] ${s.sha256.slice(0, 8)}`));
        const rm = el('button', 'danger', 'Remove');
        rm.addEventListener('click', () => {
          chrome.runtime.sendMessage(
            { type: 'popup.removeSkill', id: s.id, scope: s.scope, agentId: s.agentId },
            () => refreshInstalled(),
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
        const rm = el('button', 'danger', 'Remove');
        rm.addEventListener('click', () => {
          chrome.runtime.sendMessage(
            { type: 'popup.removeMcp', name: m.name, scope: m.scope, agentId: m.agentId },
            () => refreshInstalled(),
          );
        });
        li.appendChild(rm);
        mcpList.appendChild(li);
      }
    }
  });
}

function refreshAudit(): void {
  chrome.runtime.sendMessage({ type: 'popup.audit' }, (resp) => {
    const r = resp as { ok?: boolean; entries?: AuditEntry[] };
    const list = document.getElementById('audit-list')!;
    list.replaceChildren();
    const entries = r?.entries ?? [];
    if (!entries.length) {
      list.appendChild(el('li', 'empty', 'No recent security actions recorded.'));
      return;
    }
    for (const e of entries) {
      const li = el('li', 'kv');
      const cls = e.outcome === 'approved' ? 'badge ok' : e.outcome === 'error' ? 'badge err' : 'badge warn';
      const top = el('div', 'row');
      top.appendChild(el('span', 'origin', `${e.action}: ${e.target}`));
      top.appendChild(el('span', cls, e.outcome));
      li.appendChild(top);
      li.appendChild(el('div', 'empty', `${e.origin} • ${new Date(e.timestamp).toLocaleTimeString()}${e.detail ? ` • ${e.detail}` : ''}`));
      list.appendChild(li);
    }
  });
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab!;
    for (const b of document.querySelectorAll('.tab')) b.classList.remove('active');
    btn.classList.add('active');
    for (const panel of document.querySelectorAll<HTMLElement>('.tab-panel')) {
      panel.style.display = panel.id === `tab-${target}` ? 'block' : 'none';
    }
    if (target === 'status') refreshStatus();
    if (target === 'installed') refreshInstalled();
    if (target === 'audit') refreshAudit();
  });
}

refreshStatus();
