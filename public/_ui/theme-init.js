(() => {
  const key = 'cfbed-theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  let mode = 'system';
  try {
    const saved = localStorage.getItem(key);
    if (['light', 'dark', 'system'].includes(saved)) mode = saved;
  } catch {}

  // 首屏同步检测是否已有本地账号或 OAuth 回跳，避免已登录用户看到登录卡片闪烁
  try {
    const hash = location.hash || '';
    const hasOAuth = hash.startsWith('#oauth=');
    const savedAccounts = JSON.parse(localStorage.getItem('cfbed-accounts') || '[]');
    if (hasOAuth || (Array.isArray(savedAccounts) && savedAccounts.length > 0)) {
      root.dataset.auth = 'booting';
    }
  } catch {}

  function apply() {
    const dark = mode === 'dark' || (mode === 'system' && system.matches);
    root.dataset.themeMode = mode;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.style.colorScheme = root.dataset.theme;
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) themeColor.content = dark ? '#131312' : '#fafaf9';
    const colorScheme = document.querySelector('meta[name="color-scheme"]');
    if (colorScheme) colorScheme.content = root.dataset.theme;
    for (const button of document.querySelectorAll('[data-theme-option]')) {
      button.setAttribute('aria-pressed', String(button.dataset.themeOption === mode));
    }
  }

  apply();
  system.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    const switcher = document.getElementById('theme-switch');
    if (switcher) {
      switcher.addEventListener('click', (event) => {
        const button = event.target.closest('button');
        if (!button) return;
        mode = button.dataset.themeOption;
        try { localStorage.setItem(key, mode); } catch {}
        apply();
      });
    }
  });
})();
