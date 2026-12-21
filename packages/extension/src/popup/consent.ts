const params = new URLSearchParams(window.location.search);
const targetOrigin = params.get('origin') ?? '';
const originBox = document.getElementById('origin-box')!;
originBox.textContent = targetOrigin || 'Unknown origin';

function decide(approved: boolean): void {
  if (!targetOrigin) {
    window.close();
    return;
  }
  chrome.runtime.sendMessage({ type: 'popup.setConsent', origin: targetOrigin, approved }, () => {
    window.close();
  });
}

document.getElementById('allow')!.addEventListener('click', () => decide(true));
document.getElementById('deny')!.addEventListener('click', () => decide(false));

export {};
