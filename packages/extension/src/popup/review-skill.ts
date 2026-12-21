interface SkillReviewData {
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
  findings: Array<{ severity: 'info' | 'warning' | 'high'; file?: string; reason: string }>;
  errors: string[];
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

const params = new URLSearchParams(window.location.search);
const reviewId = params.get('id') ?? '';
const contentBox = document.getElementById('content')!;
const agentBadge = document.getElementById('agent-badge')!;
const approveBtn = document.getElementById('approve') as HTMLButtonElement;
const scriptOpt = document.getElementById('script-opt')!;
const allowScriptsBox = document.getElementById('allow-scripts') as HTMLInputElement;

function sendDecision(approved: boolean): void {
  const checked = document.querySelector<HTMLInputElement>('input[name="scope"]:checked');
  chrome.runtime.sendMessage(
    {
      type: 'review.decide',
      id: reviewId,
      decision: {
        approved,
        scope: checked?.value ?? 'session',
        allowScripts: allowScriptsBox.checked,
      },
    },
    () => window.close(),
  );
}

document.getElementById('deny')!.addEventListener('click', () => sendDecision(false));
approveBtn.addEventListener('click', () => sendDecision(true));

chrome.runtime.sendMessage({ type: 'review.get', id: reviewId }, (resp) => {
  const r = resp as { ok?: boolean; data?: SkillReviewData; error?: string };
  if (!r?.ok || !r.data) {
    contentBox.textContent = r?.error ?? 'Unable to load review request.';
    approveBtn.disabled = true;
    return;
  }

  const d = r.data;
  agentBadge.textContent = d.agentId;
  contentBox.replaceChildren();

  contentBox.appendChild(el('div', 'kv', `Origin: ${d.origin}`));
  contentBox.appendChild(el('div', 'kv', `Skill: ${d.skillId} (v${d.version}) — requested: ${d.requestedScope}`));
  const digestEl = el('div', 'origin', `SHA-256: ${d.sha256 ? `${d.sha256.slice(0, 16)}…` : 'none'}`);
  if (d.sha256) digestEl.title = d.sha256;
  contentBox.appendChild(digestEl);

  if (d.errors.length) {
    const errBox = el('div', 'err-box');
    errBox.appendChild(el('strong', undefined, 'Validation Errors:'));
    for (const err of d.errors) {
      errBox.appendChild(el('div', undefined, `• ${err}`));
    }
    contentBox.appendChild(errBox);
    approveBtn.disabled = true;
  }

  if (d.findings.length) {
    const warnBox = el('div', 'warn-box');
    warnBox.appendChild(el('strong', undefined, 'Safety Findings:'));
    for (const f of d.findings) {
      warnBox.appendChild(el('div', undefined, `[${f.severity.toUpperCase()}] ${f.file ? `${f.file}: ` : ''}${f.reason}`));
    }
    contentBox.appendChild(warnBox);
  }

  if (d.hasScripts) {
    scriptOpt.style.display = 'block';
  }

  contentBox.appendChild(el('h2', undefined, `Files (${d.files.length})`));
  const ul = el('ul', 'file-list');
  for (const f of d.files) {
    ul.appendChild(el('li', 'origin', `${f.path} (${f.sizeBytes} B)`));
  }
  contentBox.appendChild(ul);

  if (d.skillMdPreview) {
    const details = document.createElement('details');
    details.style.marginTop = '8px';
    details.appendChild(el('summary', undefined, 'Preview SKILL.md'));
    details.appendChild(el('pre', 'preview', d.skillMdPreview));
    contentBox.appendChild(details);
  }
});

export {};
