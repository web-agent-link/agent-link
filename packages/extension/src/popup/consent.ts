const params = new URLSearchParams(window.location.search);
const targetOrigin = params.get('origin') ?? '';
const originBox = document.getElementById('origin-box')!;
originBox.textContent = targetOrigin || 'Unknown origin';

const allowBtn = document.getElementById('allow') as HTMLButtonElement;
const denyBtn = document.getElementById('deny') as HTMLButtonElement;

function setLoading(btn: HTMLButtonElement, label: string): void {
  allowBtn.disabled = true;
  denyBtn.disabled = true;
  btn.classList.add('is-loading');
  btn.setAttribute('aria-busy', 'true');
  const spinner = document.createElement('span');
  spinner.className = 'btn-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  btn.replaceChildren(spinner, document.createTextNode(label));
}

function decide(approved: boolean): void {
  if (!targetOrigin) {
    window.close();
    return;
  }
  setLoading(approved ? allowBtn : denyBtn, approved ? 'Allowing…' : 'Denying…');
  chrome.runtime.sendMessage({ type: 'popup.setConsent', origin: targetOrigin, approved }, () => {
    window.close();
  });
}

allowBtn.addEventListener('click', () => decide(true));
denyBtn.addEventListener('click', () => decide(false));

export {};
