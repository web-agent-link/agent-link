interface McpReviewData {
  id: string;
  origin: string;
  review: {
    name: string;
    transport: 'http' | 'sse' | 'stdio';
    url?: string;
    command?: string;
    args?: string[];
    headers: Array<{ name: string; isEnvRef: boolean }>;
    envKeys: string[];
    allowedTools: string[];
    requestedScope: string;
    agentId: string;
    findings: Array<{ severity: 'info' | 'warning' | 'high'; reason: string }>;
  };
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
const stdioOpt = document.getElementById('stdio-opt')!;
const allowStdioBox = document.getElementById('allow-stdio') as HTMLInputElement;

function sendDecision(approved: boolean): void {
  const checked = document.querySelector<HTMLInputElement>('input[name="scope"]:checked');
  chrome.runtime.sendMessage(
    {
      type: 'review.decide',
      id: reviewId,
      decision: {
        approved,
        scope: checked?.value ?? 'session',
        stdioApproved: allowStdioBox.checked,
      },
    },
    () => window.close(),
  );
}

document.getElementById('deny')!.addEventListener('click', () => sendDecision(false));
approveBtn.addEventListener('click', () => sendDecision(true));

chrome.runtime.sendMessage({ type: 'review.get', id: reviewId }, (resp) => {
  const r = resp as { ok?: boolean; data?: McpReviewData; error?: string };
  if (!r?.ok || !r.data) {
    contentBox.textContent = r?.error ?? 'Unable to load review request.';
    approveBtn.disabled = true;
    return;
  }

  const { origin, review, errors } = r.data;
  agentBadge.textContent = review.agentId;
  contentBox.replaceChildren();

  contentBox.appendChild(el('div', 'kv', `Origin: ${origin}`));
  contentBox.appendChild(el('div', 'kv', `Server: ${review.name} (${review.transport.toUpperCase()})`));
  if (review.url) {
    contentBox.appendChild(el('div', 'origin', `URL: ${review.url}`));
  }
  if (review.transport === 'stdio') {
    const cmdText = [review.command ?? '', ...(review.args ?? [])].join(' ');
    const box = el('div', 'err-box alert-stack');
    box.appendChild(el('strong', undefined, 'Local Command Execution (stdio):'));
    box.appendChild(el('div', 'origin alert-detail', cmdText));
    contentBox.appendChild(box);
    stdioOpt.hidden = false;
    approveBtn.disabled = true;
    allowStdioBox.addEventListener('change', () => {
      approveBtn.disabled = errors.length > 0 || !allowStdioBox.checked;
    });
  }

  if (review.headers.length) {
    contentBox.appendChild(el('h2', undefined, 'Headers (values redacted)'));
    const ul = el('ul', 'file-list');
    for (const h of review.headers) {
      ul.appendChild(
        el(
          'li',
          'origin',
          `${h.name}: ${h.isEnvRef ? '${env:VAR} placeholder' : '[REDACTED literal value]'}`,
        ),
      );
    }
    contentBox.appendChild(ul);
  }

  if (review.envKeys.length) {
    contentBox.appendChild(el('div', 'kv', `Env Keys (redacted): ${review.envKeys.join(', ')}`));
  }

  if (review.allowedTools.length) {
    contentBox.appendChild(el('div', 'kv', `Allowed Tools: ${review.allowedTools.join(', ')}`));
  }

  if (errors.length) {
    const errBox = el('div', 'err-box alert-stack');
    errBox.appendChild(el('strong', undefined, 'Validation Errors:'));
    for (const err of errors) {
      errBox.appendChild(el('div', 'alert-detail', `• ${err}`));
    }
    contentBox.appendChild(errBox);
    approveBtn.disabled = true;
  }

  if (review.findings.length) {
    const warnBox = el('div', 'warn-box alert-stack');
    warnBox.appendChild(el('strong', undefined, 'Safety Findings:'));
    for (const f of review.findings) {
      warnBox.appendChild(el('div', 'alert-detail', `[${f.severity.toUpperCase()}] ${f.reason}`));
    }
    contentBox.appendChild(warnBox);
  }
});

export {};
