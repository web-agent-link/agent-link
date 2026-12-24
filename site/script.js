(() => {
  const root = document.documentElement;
  const themeBtn = document.getElementById('theme-toggle');
  const saved = localStorage.getItem('agentlink-theme');
  if (saved === 'light' || saved === 'dark') {
    root.setAttribute('data-theme', saved);
  }

  themeBtn?.addEventListener('click', () => {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const current = root.getAttribute('data-theme') || (prefersDark ? 'dark' : 'light');
    const next = current === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    localStorage.setItem('agentlink-theme', next);
  });

  // Code tabs
  const tabs = document.querySelectorAll('.code-tab');
  const panels = document.querySelectorAll('.code-block');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-tab');
      tabs.forEach((t) => {
        const active = t === tab;
        t.classList.toggle('active', active);
        t.setAttribute('aria-selected', String(active));
      });
      panels.forEach((p) => {
        p.hidden = p.getAttribute('data-panel') !== target;
      });
    });
  });

  // Copy helpers
  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
    } catch {
      btn.textContent = 'Copy failed';
      setTimeout(() => {
        btn.textContent = 'Copy';
      }, 1400);
    }
  }

  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-copy-target');
      const el = id ? document.getElementById(id) : null;
      if (el) void copyText(el.textContent?.trim() || '', btn);
    });
  });

  const copyCodeBtn = document.querySelector('.copy-code-btn');
  copyCodeBtn?.addEventListener('click', () => {
    const visible = Array.from(panels).find((p) => !p.hidden);
    if (visible) void copyText(visible.textContent || '', copyCodeBtn);
  });
})();
