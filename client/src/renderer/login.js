/* global api */
// 登录页和连接状态（p1c design.md 决策 3）。主进程的 ConnectionManager 决定显示登录页还是主界面：
// - 登录页时主界面整个隐藏，并去掉主界面的 data-testid（登录前不显示对话界面）；主界面时登录页同样去掉 data-testid；
// - token 只在点登录时交给主进程，不留在页面里。
(() => {
  const $ = (id) => document.getElementById(id);
  const page = $('login-page');
  const appRoot = $('app');
  const form = $('login-form');
  const urlInput = $('login-url');
  const tokenInput = $('login-token');
  const caPath = $('login-ca-path');
  const caClear = $('login-ca-clear');
  const error = $('login-error');
  const submit = $('login-submit');
  const connStatus = $('conn-status');
  const NO_CA = '未选择：使用系统自带的根证书';
  let phase = null;

  const showError = (text) => {
    error.textContent = text || '';
    error.classList.toggle('hidden', !text);
  };

  function render(view) {
    document.body.classList.remove('moor-booting');
    connStatus.textContent = view.stateText;
    connStatus.dataset.state = view.state;
    caPath.textContent = view.caLabel || NO_CA;
    caClear.classList.toggle('hidden', !view.caLabel);
    if (view.phase === 'login') {
      if (phase !== 'login') {
        urlInput.value = view.url || urlInput.value;
        tokenInput.value = '';
      }
      showError(view.error);
      page.classList.remove('hidden');
      page.setAttribute('data-testid', 'login-page');
      appRoot.classList.add('hidden');
      appRoot.removeAttribute('data-testid');
      document.body.classList.add('moor-login');
    } else {
      showError('');
      tokenInput.value = '';
      page.classList.add('hidden');
      page.removeAttribute('data-testid');
      appRoot.classList.remove('hidden');
      appRoot.setAttribute('data-testid', 'main-shell');
      document.body.classList.remove('moor-login');
    }
    phase = view.phase;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = urlInput.value.trim();
    if (!url.startsWith('wss://')) {
      showError('地址必须以 wss:// 开头');
      return;
    }
    submit.disabled = true;
    showError('');
    try {
      const r = await api.authLogin(url, tokenInput.value);
      if (!r.ok) showError(r.error);
    } finally {
      submit.disabled = false;
    }
  });
  $('login-ca-pick').addEventListener('click', async () => {
    const r = await api.authPickCa();
    if (!r.ok && !r.canceled) showError(r.message);
  });
  caClear.addEventListener('click', () => api.authClearCa());
  $('btn-logout').addEventListener('click', () => api.authLogout());

  api.onAuthChanged(render);
  api.authView().then(render);
})();
