/* global api */
// 登录页、没有分配 VM 的页面和连接状态（p1c design.md 决策 3；p2-manager 决策 17）。主进程的 ConnectionManager 决定
// 显示哪一页：
// - 登录页、没有 VM 的页面时主界面整个隐藏，并去掉主界面的 data-testid（登录前不显示对话界面）；主界面时登录页同样
//   去掉 data-testid；
// - 密码只在点登录时交给主进程，不留在页面里。
(() => {
  const $ = (id) => document.getElementById(id);
  const page = $('login-page');
  const noVmPage = $('no-vm-page');
  const noVmReclaimed = $('no-vm-reclaimed');
  const appRoot = $('app');
  const form = $('login-form');
  const urlInput = $('login-url');
  const usernameInput = $('login-username');
  const passwordInput = $('login-password');
  const caPath = $('login-ca-path');
  const caClear = $('login-ca-clear');
  const error = $('login-error');
  const submit = $('login-submit');
  const connStatus = $('conn-status');
  const brokenPage = $('bundle-broken-page');
  const brokenMessage = $('bundle-broken-message');
  const NO_CA = '未选择：使用系统自带的根证书';
  let phase = null;
  /** 安装包自带连接信息（p3b-vm-access 决策 11）：地址和 CA 两项从页面上去掉，提交时不带地址。进程里不会变。 */
  let bundled = false;

  // 地址和 CA 两项整个从页面上去掉（不只是隐藏）：应用里没有改它们的入口
  function dropGatewayFields() {
    bundled = true;
    for (const id of ['login-url-field', 'login-ca-field']) {
      const el = $(id);
      if (el) el.remove();
    }
  }

  const showError = (text) => {
    error.textContent = text || '';
    error.classList.toggle('hidden', !text);
  };

  function showMain(on) {
    appRoot.classList.toggle('hidden', !on);
    if (on) appRoot.setAttribute('data-testid', 'main-shell');
    else appRoot.removeAttribute('data-testid');
  }

  function showLogin(on) {
    page.classList.toggle('hidden', !on);
    if (on) page.setAttribute('data-testid', 'login-page');
    else page.removeAttribute('data-testid');
  }

  function render(view) {
    document.body.classList.remove('deepsea-booting');
    // 状态文字由主进程拼好（connectionStateText），这里原样显示
    connStatus.textContent = view.stateText;
    connStatus.dataset.state = view.state;
    if (view.bundled && !bundled) dropGatewayFields();
    caPath.textContent = view.caLabel || NO_CA;
    caClear.classList.toggle('hidden', !view.caLabel);
    // 换页时清掉密码框（选 CA 等登录页上的变化不清，免得填好的密码被冲掉）
    if (view.phase !== phase) passwordInput.value = '';
    if (view.phase === 'broken') {
      // 连接文件损坏：登录表单整个去掉，只显示提示
      page.remove();
      noVmPage.classList.add('hidden');
      showMain(false);
      brokenMessage.textContent = view.error || '';
      brokenPage.classList.remove('hidden');
      // 和登录页一样：只在显示时带 data-testid
      brokenPage.setAttribute('data-testid', 'bundle-broken-page');
      document.body.classList.add('deepsea-login');
      phase = view.phase;
      return;
    }
    if (view.phase === 'login') {
      if (phase !== 'login') {
        if (!bundled) urlInput.value = view.url || urlInput.value;
        usernameInput.value = view.username || usernameInput.value;
      }
      showError(view.error);
      showLogin(true);
      noVmPage.classList.add('hidden');
      showMain(false);
      document.body.classList.add('deepsea-login');
    } else if (view.phase === 'no_vm') {
      showError('');
      showLogin(false);
      noVmReclaimed.classList.toggle('hidden', !view.reclaimed);
      noVmPage.classList.remove('hidden');
      showMain(false);
      document.body.classList.add('deepsea-login');
    } else {
      showError('');
      showLogin(false);
      noVmPage.classList.add('hidden');
      showMain(true);
      document.body.classList.remove('deepsea-login');
    }
    phase = view.phase;
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    // 带连接文件时不带地址（主进程用连接文件里的）
    const url = bundled ? '' : urlInput.value.trim();
    if (!bundled && !url.startsWith('wss://')) {
      showError('地址必须以 wss:// 开头');
      return;
    }
    submit.disabled = true;
    showError('');
    try {
      const r = await api.authLogin(url, usernameInput.value.trim(), passwordInput.value);
      if (!r.ok) showError(r.error);
      else passwordInput.value = '';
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
  $('no-vm-logout').addEventListener('click', () => api.authLogout());
  const retry = $('no-vm-retry');
  retry.addEventListener('click', async () => {
    retry.disabled = true;
    try {
      await api.authRetry();
    } finally {
      retry.disabled = false;
    }
  });

  api.onAuthChanged(render);
  api.authView().then(render);
})();
