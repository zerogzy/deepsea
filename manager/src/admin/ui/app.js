// Moor 管理后台的网页（p2-manager design.md 决策 7「网页」）。原生 ES 模块，不打包，由后台直接提供。
// - 数据一律经 dom.js（textContent / createElement）放进页面，不用 innerHTML。
// - fetch 统一带 X-Moor-Admin: 1，同源；会话在 HttpOnly 的 cookie 里，脚本不碰它，也不往 localStorage 里存任何东西。
// - hash 路由：#/、#/vms、#/subs、#/audit、#/usage、#/alerts、#/settings、#/admins（元素的 data-testid 见 manager/test/ui/ids.ts）。
import { el, replace, setText } from './dom.js';

const $ = (id) => document.getElementById(id);
const byTestId = (root, id) => root.querySelector(`[data-testid="${id}"]`);

/** 调后台接口：回 {status, body}；网络错误时 status 为 0。 */
export async function api(method, path, body) {
  const init = { method, headers: { 'X-Moor-Admin': '1' }, credentials: 'same-origin' };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(`/admin/api/${path}`, init);
  } catch {
    return { status: 0, body: null };
  }
  let parsed = null;
  const text = await res.text();
  if (text !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return { status: res.status, body: parsed };
}

// ---- 登录 ----

const loginView = $('login-view');
const appView = $('app-view');
const loginForm = $('login-form');
const loginError = byTestId(loginForm, 'login-error');

function showLogin(message) {
  appView.hidden = true;
  loginView.hidden = false;
  if (message) {
    setText(loginError, message);
    loginError.hidden = false;
  } else {
    loginError.hidden = true;
  }
}

const LOGIN_ERRORS = {
  bad_credentials: '用户名或密码不对',
  locked: '登录失败次数太多，账号暂时锁定，请稍后再试',
  busy: '服务器忙，请稍后再试',
};

loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const data = new FormData(loginForm);
  const r = await api('POST', 'login', { username: String(data.get('username') ?? ''), password: String(data.get('password') ?? '') });
  loginForm.elements.namedItem('password').value = '';
  if (r.status !== 200) {
    showLogin(LOGIN_ERRORS[r.body?.error] ?? '登录失败');
    return;
  }
  await enterApp(r.body.admin);
});

$('logout').addEventListener('click', async () => {
  await api('POST', 'logout');
  showLogin();
});

async function enterApp(admin) {
  setText(byTestId(appView, 'current-admin'), admin.username);
  loginView.hidden = true;
  appView.hidden = false;
  await route();
}

// ---- 路由 ----

const page = $('page');

/** 各页的渲染函数：返回要放进 #page 的元素。 */
const PAGES = {
  '': () => el('section', {}, el('h2', {}, '首页')),
};

async function route() {
  if (appView.hidden) return;
  const name = location.hash.replace(/^#\/?/, '');
  const render = Object.hasOwn(PAGES, name) ? PAGES[name] : PAGES[''];
  replace(page, await render());
}

window.addEventListener('hashchange', () => void route());

// ---- 启动：有会话就进后台，否则显示登录表单 ----

const me = await api('GET', 'me');
if (me.status === 200) await enterApp(me.body);
else showLogin();
