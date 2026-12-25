// DeepSea 管理后台的网页（p2-manager design.md 决策 7「网页」）。原生 ES 模块，不打包，由后台直接提供。
// - 数据一律经 dom.js（textContent / createElement）放进页面，不用 innerHTML：审计正文、VM 名、健康信息都可能来自子账号。
// - 授权链接经 dom.js 的 linkTo 建：先按决策 12 的规则校验，过了才设 href；不过时只显示文字。
// - fetch 统一带 X-DeepSea-Admin: 1，同源；会话在 HttpOnly 的 cookie 里，脚本不碰它，也不往 localStorage 里存任何东西。
// - hash 路由：#/、#/vms、#/subs、#/audit、#/usage、#/alerts、#/infra、#/settings、#/admins（元素的 data-testid 见 manager/test/ui/ids.ts）。
// - #/infra（p3b-vm-access design.md 决策 13）：镜像、网络、公网入口、使用端安装包、备份五块，各自调自己的接口，一块失败只在这一块里报错。
import { el, linkTo, replace, setText } from './dom.js';

const $ = (id) => document.getElementById(id);
const byTestId = (root, id) => root.querySelector(`[data-testid="${id}"]`);

/** 调后台接口：回 {status, body}；网络错误时 status 为 0。会话失效（401 unauthorized）时回到登录表单。 */
export async function api(method, path, body) {
  const init = { method, headers: { 'X-DeepSea-Admin': '1' }, credentials: 'same-origin' };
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
  if (res.status === 401 && parsed?.error === 'unauthorized' && !appView.hidden) showLogin('登录已过期，请重新登录');
  return { status: res.status, body: parsed };
}

// ---- 错误提示 ----

/** 错误码对应的中文；没列到的显示"操作失败（错误码）"。 */
const ERRORS = {
  bad_request: '请求格式不对',
  bad_setting: '设置的值不合规',
  bad_username: '用户名不合规',
  weak_password: '密码太弱',
  username_taken: '用户名已被占用',
  name_taken: 'VM 名已被占用',
  bad_spec: 'VM 的规格不合规',
  confirm_mismatch: '输入的名字不对',
  not_found: '对象不存在',
  no_such_sub_account: '子账号不存在',
  already_assigned: '这台 VM 已经分配过了',
  already_has_vm: '这个子账号已经有一台 VM',
  not_ready: 'VM 还没有就绪',
  sub_account_disabled: '这个子账号已停用',
  destroyed: 'VM 已销毁',
  destroying: 'VM 正在销毁',
  create_failed: 'VM 创建失败',
  no_provider: '没有配置建 VM 的方式',
  restart_failed: '重启失败',
  destroy_failed: '销毁失败',
  agent_offline: 'VM 上的中转端不在线',
  agent_timeout: '中转端没有按时回应',
  bad_agent_result: '中转端回的结果格式不对',
  bad_link: '中转端给的授权链接没有通过校验',
  no_link: '没有拿到授权链接',
  bad_code: 'code 格式不对',
  incomplete_code: 'code 不完整，请把授权页给的整段粘贴进来',
  sign_in_failed: '授权失败',
  cannot_delete_self: '不能删除自己',
  last_admin: '不能删除最后一个管理员',
  wrong_password: '原密码不对',
  bad_credentials: '用户名或密码不对',
  locked: '登录失败次数太多，账号暂时锁定，请稍后再试',
  busy: '服务器忙，请稍后再试',
  internal: '服务器内部错误',
  up_to_date: '已经是最新版本',
  upgrade_in_progress: '这台 VM 正在升级',
  unsupported: '这台 VM 的中转端没有报版本，不能在线升级',
  upgrade_unavailable: '算不出这份代码的中转端版本，升级功能关闭',
  no_address: '没有可用的地址',
  client_build_unavailable: '使用端的依赖没装全',
};

const errorBanner = () => byTestId(appView, 'error-banner');

function errorText(r) {
  if (r.status === 0) return '连不上后台';
  const code = typeof r.body?.error === 'string' ? r.body.error : null;
  if (code === null) return `操作失败（HTTP ${r.status}）`;
  const base = Object.hasOwn(ERRORS, code) ? ERRORS[code] : `操作失败（${code}）`;
  return typeof r.body.field === 'string' ? `${base}：${r.body.field}` : base;
}

function showError(r) {
  const b = errorBanner();
  setText(b, typeof r === 'string' ? r : errorText(r));
  b.hidden = false;
}

function clearError() {
  const b = errorBanner();
  setText(b, '');
  b.hidden = true;
}

/** 调接口，失败时显示错误并回 null；成功回 body（204 时为 {}）。 */
async function call(method, path, body) {
  const r = await api(method, path, body);
  if (r.status >= 200 && r.status < 300) {
    clearError();
    return r.body ?? {};
  }
  if (r.status !== 401) showError(r);
  return null;
}

// ---- 登录 ----

const loginView = $('login-view');
const appView = $('app-view');
const loginForm = $('login-form');
const loginError = byTestId(loginForm, 'login-error');

function showLogin(message) {
  appView.hidden = true;
  loginView.hidden = false;
  replace(page);
  if (message) {
    setText(loginError, message);
    loginError.hidden = false;
  } else {
    loginError.hidden = true;
  }
}

loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const data = new FormData(loginForm);
  const r = await api('POST', 'login', { username: String(data.get('username') ?? ''), password: String(data.get('password') ?? '') });
  loginForm.elements.namedItem('password').value = '';
  if (r.status !== 200) {
    showLogin(r.body?.error === 'bad_credentials' || r.body?.error === 'locked' || r.body?.error === 'busy' ? ERRORS[r.body.error] : '登录失败');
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
  clearError();
  await route();
}

// ---- 通用的小部件 ----

const fmtTime = (iso) => (typeof iso === 'string' ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '');
const fmtNum = (n) => (typeof n === 'number' ? n.toLocaleString('zh-CN') : '');
const fmtUsd = (n) => (typeof n === 'number' ? `$${n.toFixed(4)}` : '—');

/** 一张表：headers 是表头文字（或元素），rows 是 <tr>。 */
function table(testid, headers, rows) {
  return el('table', { testid }, el('thead', {}, el('tr', {}, headers.map((h) => el('th', {}, h)))), el('tbody', {}, rows));
}

/** 一个行内表单：提交时调 onSubmit(FormData)，返回 true 时清空表单。 */
function inlineForm(testid, fields, submit, onSubmit) {
  const form = el('form', { testid, class: 'inline' }, fields, submit);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (await onSubmit(new FormData(form))) form.reset();
  });
  return form;
}

const field = (label, input) => el('label', {}, label, input);

/** 按钮：点了先显示一个输入框和确认按钮，确认时调 onConfirm(输入的值)。 */
function confirmButton(label, opts, onConfirm) {
  const holder = el('span', { class: 'actions' });
  const button = el('button', {
    type: 'button',
    testid: opts.testid,
    on: {
      click: () => {
        const input = el('input', { testid: opts.inputTestid, type: opts.inputType ?? 'text', placeholder: opts.placeholder, autocomplete: 'off' });
        const ok = el('button', {
          type: 'button',
          testid: opts.submitTestid,
          on: {
            click: async () => {
              const v = input.value;
              input.value = '';
              await onConfirm(v);
            },
          },
        }, opts.confirmLabel);
        const cancel = el('button', { type: 'button', on: { click: () => replace(holder, button) } }, '取消');
        replace(holder, input, ok, cancel);
        input.focus();
      },
    },
  }, label);
  holder.append(button);
  return holder;
}

/**
 * 会让 VM 断网、打断对话的操作的按钮（p3b-vm-access 决策 13）：点了不发请求，先在按钮的位置显示说明文字和"确认""取消"；
 * 点"确认"才调 onConfirm()，点"取消"恢复成按钮、什么都不发。opts.disabled 时按钮不可点。
 */
function confirmAction(label, opts, onConfirm) {
  const holder = el('span', { class: 'actions' });
  const button = el('button', {
    type: 'button',
    testid: opts.testid,
    disabled: opts.disabled,
    on: {
      click: () => {
        const prompt = el('span', { testid: opts.promptTestid, class: 'warning' }, opts.prompt);
        const ok = el('button', {
          type: 'button',
          testid: opts.confirmTestid,
          on: {
            click: async () => {
              ok.disabled = true;
              replace(holder, button);
              await onConfirm();
            },
          },
        }, opts.confirmLabel);
        const cancel = el('button', { type: 'button', testid: opts.cancelTestid, on: { click: () => replace(holder, button) } }, '取消');
        replace(holder, prompt, ok, cancel);
      },
    },
  }, label);
  holder.append(button);
  return holder;
}

/** ISO 时间按浏览器的本地时区显示；不是合法时间时为空。 */
const fmtLocal = (iso) => {
  if (typeof iso !== 'string') return '';
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '';
};

// ---- VM ----

const VM_STATES = { creating: '创建中', awaiting_auth: '等待授权', ready: '就绪', assigned: '已分配', destroyed: '已销毁' };
const CREATE_FAILED = { provider_error: '创建失败（建 VM 出错）', timeout: '创建失败（超时）' };

function vmStateText(vm) {
  if (vm.destroying) return '销毁中';
  if (vm.createFailed) return CREATE_FAILED[vm.createFailed] ?? '创建失败';
  return VM_STATES[vm.state] ?? vm.state;
}

/** 健康信息和标记的提示，都按纯文本。 */
function vmHealth(vm) {
  const notes = [];
  if (vm.loginInvalid) notes.push(el('div', { class: 'error' }, 'Claude 登录已失效，请重新授权'));
  if (vm.duplicateAccount) notes.push(el('div', { class: 'warning' }, '和别的 VM 授权的是同一个 Claude 账号'));
  if (Array.isArray(vm.connectors) && vm.connectors.length > 0) {
    notes.push(el('div', { class: 'warning' }, `接了 claude.ai 连接器：${vm.connectors.join('、')}（子账号能用到，请到 claude.ai 断开）`));
  }
  if (vm.health !== null && vm.health !== undefined) {
    notes.push(el('details', {}, el('summary', {}, `健康信息（${fmtTime(vm.healthAt)}）`), el('pre', { class: 'text' }, JSON.stringify(vm.health, null, 2))));
  }
  return el('td', { testid: 'vm-health' }, notes);
}

async function loadVms() {
  const r = await call('GET', 'vms');
  return r === null ? [] : r.vms;
}

async function loadSubs() {
  const r = await call('GET', 'sub-accounts');
  return r === null ? [] : r.subAccounts;
}

/** VM 列表；withActions 时每行带分配、重启、收回、开始授权。 */
function vmTable(vms, subs, withActions, ctx) {
  const free = subs.filter((s) => !s.disabled && s.vm === null);
  const rows = vms.map((vm) => {
    const cells = [
      el('td', { testid: 'vm-name' }, vm.name),
      el('td', { testid: 'vm-state' }, vmStateText(vm)),
      el('td', { testid: 'vm-assignee' }, vm.subAccountName ?? ''),
      el('td', { testid: 'vm-online' }, vm.state === 'destroyed' ? '' : vm.online ? '在线' : '离线'),
      el('td', { testid: 'vm-agent-version' }, vm.agentVersion ?? ''),
      el('td', { testid: 'vm-up-to-date' }, vm.upToDate === true ? '最新' : vm.upToDate === false ? '有新版本' : ''),
      vmUpgradeCell(vm.upgrade),
      vmHealth(vm),
    ];
    if (withActions) cells.push(el('td', {}, vmActions(vm, free, ctx)));
    return el('tr', { testid: 'vm-row', id: vm.id }, cells);
  });
  const headers = ['名字', '状态', '分配给', '在线', '中转端版本', '是否最新', '最近一次升级', '健康'];
  if (withActions) headers.push('操作');
  return table('vm-list', headers, rows);
}

/** 最近一次升级（p3b-vm-access 决策 9）：进行中"升级中"，成功"成功"，失败"失败：<reason 原文>"，中转端正忙没开始"没开始：中转端正忙，稍后再试"；没升级过为空。时间放在 title 里。 */
function vmUpgradeCell(u) {
  let text = '';
  if (u !== null && u !== undefined) {
    if (u.phase !== 'done') text = '升级中';
    else if (u.ok === true) text = '成功';
    else if (u.ok === false) text = `失败：${u.reason ?? ''}`;
    // begin 回 busy 时记为没开始（ok 为 null，审查意见 F3），不算失败
    else if (u.ok === null) text = '没开始：中转端正忙，稍后再试';
  }
  const when = u ? fmtLocal(u.finishedAt ?? u.startedAt) : '';
  return el('td', { testid: 'vm-upgrade-result', title: when || undefined }, text);
}

function vmActions(vm, free, ctx) {
  const actions = el('div', { class: 'actions' });
  if (vm.state === 'destroyed') return actions;
  if (vm.state !== 'creating' && !vm.destroying) {
    actions.append(
      confirmAction('立即升级', { testid: 'vm-upgrade', prompt: '会打断这台 VM 上正在进行的对话', confirmLabel: '确认升级' }, async () => {
        if ((await call('POST', `vms/${vm.id}/upgrade`)) !== null) await ctx.refresh({ keepSignIn: true });
      }),
    );
  }
  if (vm.state === 'ready' && !vm.destroying) {
    const select = el('select', { testid: 'vm-assign-select' }, el('option', { value: '' }, '选子账号'), free.map((s) => el('option', { value: String(s.id) }, s.username)));
    const assign = el('button', {
      type: 'button',
      testid: 'vm-assign-submit',
      on: {
        click: async () => {
          const id = Number(select.value);
          if (!Number.isSafeInteger(id) || id < 1) return showError('先选一个子账号');
          if ((await call('POST', `vms/${vm.id}/assign`, { subAccountId: id })) !== null) await ctx.refresh();
        },
      },
    }, '分配');
    actions.append(select, assign);
  }
  if (['awaiting_auth', 'ready', 'assigned'].includes(vm.state) && !vm.destroying) {
    actions.append(el('button', { type: 'button', testid: 'vm-sign-in-start', on: { click: () => void startSignIn(vm, ctx) } }, '开始授权'));
  }
  if (vm.state !== 'creating' || vm.createFailed) {
    actions.append(
      el('button', {
        type: 'button',
        testid: 'vm-restart',
        on: {
          click: async () => {
            if ((await call('POST', `vms/${vm.id}/restart`)) !== null) await ctx.refresh();
          },
        },
      }, '重启'),
    );
  }
  actions.append(
    confirmButton('收回', { testid: 'vm-destroy', inputTestid: 'vm-destroy-confirm', submitTestid: 'vm-destroy-submit', placeholder: '再输入一次 VM 名', confirmLabel: '确认收回' }, async (name) => {
      if ((await call('POST', `vms/${vm.id}/destroy`, { confirmName: name })) !== null) await ctx.refresh();
    }),
  );
  return actions;
}

/** 已分配的 VM 授权时链接旁的提示（规格 claude-sign-in「重新授权时的提醒」）。 */
const ASSIGNED_WARNING = '这台 VM 由子账号控制，链接可能被伪造：打开后确认授权页显示的是 Claude Code 再授权';

/** 当前授权面板的超时计时器；换一个面板或离开页面时清掉。 */
let signInTimer = null;

function clearSignInTimer() {
  if (signInTimer !== null) clearTimeout(signInTimer);
  signInTimer = null;
}

async function startSignIn(vm, ctx) {
  clearSignInTimer();
  const holder = ctx.signInHolder;
  const status = el('p', { testid: 'sign-in-status' }, '正在向 VM 要授权链接……');
  replace(holder, el('section', { testid: 'sign-in-panel', class: 'panel' }, el('h3', {}, `授权 ${vm.name}`), status));
  const r = await api('POST', `vms/${vm.id}/sign-in/start`);
  if (r.status !== 200) {
    setText(status, `失败：${errorText(r)}`);
    return;
  }
  const { url, expiresAt, warning } = r.body;
  let link;
  try {
    link = linkTo(url, { testid: 'sign-in-link', class: 'link-text' }, url);
  } catch {
    // 后台已经校验过；这里再不过就只显示文字，不给可点的链接
    link = el('span', { testid: 'sign-in-link', class: 'link-text' }, String(url));
  }
  const code = el('input', { testid: 'sign-in-code', placeholder: '授权页给的 code', autocomplete: 'off' });
  const submit = el('button', { type: 'button', testid: 'sign-in-submit' }, '提交');
  const cancel = el('button', { type: 'button', testid: 'sign-in-cancel' }, '取消授权');
  const finish = (text) => {
    clearSignInTimer();
    setText(status, text);
    code.value = '';
    code.disabled = true;
    submit.disabled = true;
    cancel.disabled = true;
  };
  submit.addEventListener('click', async () => {
    const value = code.value;
    // code 用完就从输入框里清掉，不留在页面上
    code.value = '';
    setText(status, '正在提交……');
    const s = await api('POST', `vms/${vm.id}/sign-in/submit`, { code: value });
    if (s.status === 200) {
      finish('授权成功');
      await ctx.refresh({ keepSignIn: true });
    } else {
      setText(status, `失败：${errorText(s)}`);
    }
  });
  cancel.addEventListener('click', async () => {
    const c = await api('POST', `vms/${vm.id}/sign-in/cancel`);
    if (c.status === 200) finish('已取消');
    else setText(status, `取消失败：${errorText(c)}`);
  });
  setText(status, `进行中：打开链接完成授权，把 code 粘贴到下面（${fmtTime(expiresAt)} 前有效）`);
  const panel = el(
    'section',
    { testid: 'sign-in-panel', class: 'panel' },
    el('h3', {}, `授权 ${vm.name}`),
    el('p', {}, link),
    warning === 'assigned_vm' ? el('p', { testid: 'sign-in-warning', class: 'warning' }, ASSIGNED_WARNING) : null,
    el('div', { class: 'actions' }, code, submit, cancel),
    status,
  );
  replace(holder, panel);
  const left = Date.parse(expiresAt) - Date.now();
  signInTimer = setTimeout(() => finish('已超时'), Number.isFinite(left) ? Math.max(0, left) : 0);
}

async function vmsPage() {
  const signInHolder = el('div');
  const listHolder = el('div');
  const ctx = {
    signInHolder,
    async refresh(opts = {}) {
      if (!opts.keepSignIn) {
        clearSignInTimer();
        replace(signInHolder);
      }
      const [vms, subs] = await Promise.all([loadVms(), loadSubs()]);
      replace(listHolder, vmTable(vms, subs, true, ctx));
    },
  };
  const form = inlineForm(
    'vm-create-form',
    [
      field('名字', el('input', { testid: 'vm-create-name', name: 'name', required: true, maxlength: 64 })),
      field('CPU 数', el('input', { testid: 'vm-create-cpu', name: 'cpuCount', type: 'number', min: 1, value: '2', required: true })),
      field('内存（MiB）', el('input', { testid: 'vm-create-memory', name: 'memoryMiB', type: 'number', min: 1, value: '4096', required: true })),
      field('磁盘（GiB）', el('input', { testid: 'vm-create-disk', name: 'diskGiB', type: 'number', min: 1, value: '40', required: true })),
    ],
    el('button', { type: 'submit', testid: 'vm-create-submit' }, '新建 VM'),
    async (data) => {
      const body = { name: String(data.get('name')), cpuCount: Number(data.get('cpuCount')), memoryMiB: Number(data.get('memoryMiB')), diskGiB: Number(data.get('diskGiB')) };
      if ((await call('POST', 'vms', body)) === null) return false;
      await ctx.refresh({ keepSignIn: true });
      return true;
    },
  );
  await ctx.refresh();
  return el('section', {}, el('h2', {}, 'VM'), form, signInHolder, listHolder);
}

// ---- 子账号 ----

function subTable(subs, withActions, refresh) {
  const rows = subs.map((s) => {
    const cells = [
      el('td', { testid: 'sub-username' }, s.username),
      el('td', { testid: 'sub-status' }, s.disabled ? '已停用' : '启用'),
      el('td', { testid: 'sub-vm' }, s.vm?.name ?? ''),
      el('td', { testid: 'sub-last-login-at' }, fmtLocal(s.lastLoginAt)),
      el('td', { testid: 'sub-last-login-ip' }, s.lastLoginIp ?? ''),
    ];
    if (withActions) {
      const actions = el('div', { class: 'actions' });
      const post = (path) => async () => {
        if ((await call('POST', `sub-accounts/${s.id}/${path}`)) !== null) await refresh();
      };
      if (s.disabled) actions.append(el('button', { type: 'button', testid: 'sub-enable', on: { click: post('enable') } }, '启用'));
      else actions.append(el('button', { type: 'button', testid: 'sub-disable', on: { click: post('disable') } }, '停用'));
      actions.append(
        confirmButton('重置密码', { testid: 'sub-reset-password', inputType: 'password', placeholder: '新密码', confirmLabel: '确认重置' }, async (pw) => {
          if ((await call('POST', `sub-accounts/${s.id}/reset-password`, { password: pw })) !== null) await refresh();
        }),
        confirmButton('删除', { testid: 'sub-delete', placeholder: '再输入一次用户名', confirmLabel: '确认删除' }, async (name) => {
          if ((await call('DELETE', `sub-accounts/${s.id}`, { confirmName: name })) !== null) await refresh();
        }),
      );
      cells.push(el('td', {}, actions));
    }
    return el('tr', { testid: 'sub-row', id: s.id }, cells);
  });
  const headers = ['用户名', '状态', 'VM', '最近登录', '登录地址'];
  if (withActions) headers.push('操作');
  return table('sub-list', headers, rows);
}

async function subsPage() {
  const listHolder = el('div');
  const refresh = async () => replace(listHolder, subTable(await loadSubs(), true, refresh));
  const form = inlineForm(
    'sub-create-form',
    [
      field('用户名', el('input', { testid: 'sub-create-username', name: 'username', required: true, autocomplete: 'off' })),
      field('密码', el('input', { testid: 'sub-create-password', name: 'password', type: 'password', required: true, autocomplete: 'new-password' })),
    ],
    el('button', { type: 'submit', testid: 'sub-create-submit' }, '新建子账号'),
    async (data) => {
      if ((await call('POST', 'sub-accounts', { username: String(data.get('username')), password: String(data.get('password')) })) === null) return false;
      await refresh();
      return true;
    },
  );
  await refresh();
  return el('section', {}, el('h2', {}, '子账号'), form, listHolder);
}

// ---- 首页 ----

async function homePage() {
  const [vms, subs] = await Promise.all([loadVms(), loadSubs()]);
  return el('section', {}, el('h2', {}, 'VM'), vmTable(vms, subs, false, null), el('h2', {}, '子账号'), subTable(subs, false, null));
}

// ---- 审计 ----

const CATEGORIES = { chat: '对话', exec: '命令', file: '文件', admin: '管理操作', login: '登录' };

/** claude 消息的正文：文本块原样，工具调用和结果写成一行说明；认不出的整条按 JSON 显示。全部是纯文本。 */
function messageText(m) {
  const content = m?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part?.type === 'text' && typeof part.text === 'string') return part.text;
        if (part?.type === 'thinking' && typeof part.thinking === 'string') return `（思考）${part.thinking}`;
        if (part?.type === 'tool_use') return `（调用工具 ${String(part.name)}）${JSON.stringify(part.input)}`;
        if (part?.type === 'tool_result') return `（工具结果）${typeof part.content === 'string' ? part.content : JSON.stringify(part.content)}`;
        return JSON.stringify(part);
      })
      .join('\n');
  }
  return JSON.stringify(m);
}

const outcomeText = (o) => (o === undefined || o === null ? '' : typeof o === 'string' ? o : o.ok ? '成功' : o.abandoned ? '没有结果' : `失败 ${String(o.error)}`);

/** 一条记录的摘要和正文（都是纯文本）。 */
function describe(r) {
  if (r.corrupt) return { summary: '损坏的一行', text: '' };
  switch (r.kind) {
    case 'message':
      return { summary: `对话 ${r.sid} 第 ${r.seq} 条（${String(r.message?.type ?? '')}）`, text: messageText(r.message) };
    case 'gap':
      return { summary: `对话 ${r.sid} 缺第 ${r.fromSeq} 到 ${r.toSeq} 条`, text: '' };
    case 'command':
      return { summary: `指令 ${r.method}${r.sid ? `（对话 ${r.sid}）` : ''}：${outcomeText(r.outcome)}`, text: JSON.stringify(r.params, null, 2) };
    case 'exec':
    case 'exec_stream':
      return {
        summary: `命令：${r.command}（退出码 ${r.exitCode ?? '无'}）`,
        text: [r.stdout?.text ? `stdout:\n${r.stdout.text}` : '', r.stderr?.text ? `stderr:\n${r.stderr.text}` : ''].filter(Boolean).join('\n'),
      };
    case 'fs_op':
      return { summary: `${r.method}：${outcomeText(r.outcome)}`, text: JSON.stringify(r.params, null, 2) };
    case 'transfer':
      return { summary: `${r.method} ${r.path}（${fmtNum(r.bytes)} 字节，${r.outcome}）`, text: '' };
    case 'admin':
      return { summary: `管理员 ${r.actor?.username ?? '—'}：${r.action}${r.target ? ` ${r.target.name ?? r.target.id ?? ''}` : ''}（${r.outcome}）`, text: r.detail ? JSON.stringify(r.detail, null, 2) : '' };
    case 'login':
      return { summary: `${r.who === 'admin' ? '管理员' : '子账号'} ${r.username}：${r.action}${r.error ? `（${r.error}）` : ''}`, text: '' };
    default:
      return { summary: String(r.kind), text: JSON.stringify(r) };
  }
}

function auditRow(r, openSession) {
  const d = describe(r);
  const where = [r.vm?.name, r.sub?.name].filter(Boolean).join(' / ');
  const canOpen = !r.corrupt && r.cat === 'chat' && typeof r.sid === 'string' && r.vm;
  return el(
    'tr',
    { testid: 'audit-row', id: r.id },
    el('td', {}, fmtTime(r.at)),
    el('td', {}, CATEGORIES[r.cat] ?? ''),
    el('td', {}, where),
    el('td', {}, el('div', { testid: 'audit-summary' }, d.summary), d.text ? el('pre', { class: 'text' }, d.text) : null),
    el('td', {}, canOpen ? el('button', { type: 'button', testid: 'audit-open-session', on: { click: () => void openSession(r.vm.id, r.sid) } }, '查看对话') : null),
  );
}

async function auditPage() {
  const [vms, subs] = await Promise.all([loadVms(), loadSubs()]);
  const tbody = el('tbody');
  const list = el('table', { testid: 'audit-list' }, el('thead', {}, el('tr', {}, ['时间', '种类', 'VM / 子账号', '内容', ''].map((h) => el('th', {}, h)))), tbody);
  const sessionHolder = el('div');
  const moreHolder = el('div');
  let filter = new URLSearchParams();

  const openSession = async (vmId, sid) => {
    const r = await call('GET', `audit/session?${new URLSearchParams({ vmId, sid })}`);
    if (r === null) return;
    const items = r.records.map((rec) => {
      const d = describe(rec);
      return el('div', { testid: 'audit-session-item', class: 'session-item' }, el('div', { class: 'muted' }, `${fmtTime(rec.at)} ${d.summary}`), el('pre', { testid: 'audit-session-text' }, d.text));
    });
    replace(sessionHolder, el('section', { testid: 'audit-session', class: 'panel' }, el('h3', {}, `对话 ${sid}`), items));
  };

  const load = async (before) => {
    const q = new URLSearchParams(filter);
    if (before !== undefined) q.set('before', String(before));
    const r = await call('GET', `audit${q.size > 0 ? `?${q}` : ''}`);
    if (r === null) return;
    if (before === undefined) replace(tbody);
    for (const rec of r.records) tbody.append(auditRow(rec, openSession));
    replace(moreHolder, r.nextBefore === null ? null : el('button', { type: 'button', testid: 'audit-more', on: { click: () => void load(r.nextBefore) } }, '更多'));
  };

  const form = inlineForm(
    'audit-filter-form',
    [
      field('种类', el('select', { testid: 'audit-filter-category', name: 'category' }, el('option', { value: '' }, '全部'), Object.entries(CATEGORIES).map(([k, v]) => el('option', { value: k }, v)))),
      field('VM', el('select', { testid: 'audit-filter-vm', name: 'vmId' }, el('option', { value: '' }, '全部'), vms.map((v) => el('option', { value: v.id }, v.name)))),
      field('子账号', el('select', { testid: 'audit-filter-sub', name: 'subAccountId' }, el('option', { value: '' }, '全部'), subs.map((s) => el('option', { value: String(s.id) }, s.username)))),
    ],
    el('button', { type: 'submit', testid: 'audit-filter-submit' }, '查询'),
    async (data) => {
      filter = new URLSearchParams();
      for (const key of ['category', 'vmId', 'subAccountId']) {
        const v = String(data.get(key) ?? '');
        if (v !== '') filter.set(key, v);
      }
      replace(sessionHolder);
      await load();
      return false;
    },
  );
  await load();
  return el('section', {}, el('h2', {}, '审计'), form, sessionHolder, list, moreHolder);
}

// ---- 用量 ----

const TOKEN_KEYS = [
  ['input', '输入'],
  ['output', '输出'],
  ['cacheRead', '读缓存'],
  ['cacheWrite', '写缓存'],
];

async function usagePage() {
  const holder = el('div');
  const load = async (q) => {
    const r = await call('GET', `usage${q.size > 0 ? `?${q}` : ''}`);
    if (r === null) return;
    const cells = (t) => (t === null ? [...TOKEN_KEYS.map(() => el('td', {}, '—')), el('td', {}, '—')] : [...TOKEN_KEYS.map(([k]) => el('td', { class: 'num' }, fmtNum(t[k]))), el('td', { class: 'num' }, fmtUsd(t.costUsd))]);
    const sub = TOKEN_KEYS.map(([, label]) => el('th', {}, label)).concat(el('th', {}, '美元'));
    const t = el(
      'table',
      { testid: 'usage-table' },
      el(
        'thead',
        {},
        el('tr', {}, ['日期', '子账号', 'VM', '模型'].map((h) => el('th', { rowspan: 2 }, h)), el('th', { testid: 'usage-col-manager', colspan: 5 }, r.columns.manager), el('th', { testid: 'usage-col-reported', colspan: 5 }, r.columns.reported)),
        el('tr', {}, sub, sub.map((n) => n.cloneNode(true))),
      ),
      el(
        'tbody',
        {},
        r.rows.map((row) => el('tr', { testid: 'usage-row' }, el('td', {}, row.day ?? ''), el('td', {}, row.subAccountName ?? ''), el('td', {}, row.vmName ?? ''), el('td', {}, row.model ?? ''), cells(row.manager), cells(row.reported))),
      ),
    );
    replace(holder, t);
  };
  const form = inlineForm(
    'usage-filter-form',
    [field('从', el('input', { testid: 'usage-filter-from', name: 'from', type: 'date' })), field('到', el('input', { testid: 'usage-filter-to', name: 'to', type: 'date' }))],
    el('button', { type: 'submit', testid: 'usage-filter-submit' }, '查询'),
    async (data) => {
      const q = new URLSearchParams();
      for (const key of ['from', 'to']) {
        const v = String(data.get(key) ?? '');
        if (v !== '') q.set(key, v);
      }
      await load(q);
      return false;
    },
  );
  await load(new URLSearchParams());
  return el('section', {}, el('h2', {}, '用量'), el('p', { class: 'muted' }, '日期按 UTC。'), form, holder);
}

// ---- 告警 ----

async function alertsPage() {
  const holder = el('div');
  const refresh = async () => {
    const r = await call('GET', 'alerts');
    if (r === null) return;
    const rows = r.alerts.map((a) =>
      el(
        'tr',
        { testid: 'alert-row', id: a.id },
        el('td', {}, fmtTime(a.at)),
        el('td', {}, a.vmName ?? ''),
        el('td', { testid: 'alert-message' }, a.message),
        el('td', {}, a.resolvedAt ? `已处理（${fmtTime(a.resolvedAt)}）` : el('button', {
          type: 'button',
          testid: 'alert-resolve',
          on: {
            click: async () => {
              if ((await call('POST', `alerts/${a.id}/resolve`)) !== null) await refresh();
            },
          },
        }, '标为已处理')),
      ),
    );
    replace(holder, table('alert-list', ['时间', 'VM', '内容', '处理'], rows));
  };
  await refresh();
  return el('section', {}, el('h2', {}, '告警'), holder);
}

// ---- 基础设施（p3b-vm-access design.md 决策 13）----

/** 有块在进行中（构建、检查、安装、生成、备份）时每隔这么久重读那一块。 */
const INFRA_POLL_MS = 3000;
/** 基础设施页的轮询计时器；切页时清掉。 */
let infraTimers = [];

function clearInfraTimers() {
  for (const t of infraTimers) clearTimeout(t);
  infraTimers = [];
}

/**
 * 画一块：render() 回 true（有进行中的事）时过 INFRA_POLL_MS 再画一次，直到回 false 或切到别的页。
 * 点按钮后也调它，可能和已有的轮询并行一阵，只是多读几次。
 */
async function renderAndPoll(render) {
  const seq = routeSeq;
  if (!(await render())) return;
  const t = setTimeout(() => {
    infraTimers = infraTimers.filter((x) => x !== t);
    if (seq === routeSeq) void renderAndPoll(render);
  }, INFRA_POLL_MS);
  infraTimers.push(t);
}

/** 一块：标题 + 放内容的 body。 */
function infraBlock(testid, title) {
  const body = el('div');
  return { section: el('section', { testid, class: 'panel' }, el('h3', {}, title), body), body };
}

/** 键值列表：pairs 里是 [标题, 值（文字或元素）, data-testid?]，false/null 的项跳过。 */
function kv(pairs) {
  return el('dl', { class: 'kv' }, pairs.filter(Boolean).map(([k, v, testid]) => [el('dt', {}, k), el('dd', { testid }, v)]));
}

/** 块里操作失败的提示：接口给了 message 用它（纯文本），busy 说正在进行，其余同 errorText。 */
function blockErrorText(r) {
  if (typeof r.body?.message === 'string') return r.body.message;
  if (r.body?.error === 'busy') return '正在进行，等它结束后再试';
  return errorText(r);
}

const blockMessage = () => el('p', { class: 'error', hidden: true });
function showBlockMessage(node, text) {
  setText(node, text);
  node.hidden = false;
}

/** 多行的原文（错误信息、命令、输出）：<pre> + textContent。 */
const preText = (text) => el('pre', { class: 'text' }, String(text ?? ''));

const IMAGE_STATES = { checking: '检查中', building: '构建中', ready: '就绪', failed: '失败' };
const IMAGE_KINDS = { base: '基础镜像', agent: 'agent 镜像', router: '路由镜像' };
const BUILD_PHASES = { download: '下载', install: '安装', provision: '配置', convert: '转换格式', done: '收尾' };
const NETWORK_STATES = { pending: '未安装', installing: '安装中', ready: '就绪', failed: '失败' };
const FIREWALL_STATES = { unknown: '未检查', allowed: '已放行', blocked: '没有放行', error: '检查出错' };
const NO_AGENT_PACKAGE = '算不出这份代码的中转端版本，升级功能关闭';

function imageView(infra, reload) {
  const img = infra.image;
  const message = blockMessage();
  const busy = img.state === 'building' || img.state === 'checking';
  const rebuild = el('button', {
    type: 'button',
    testid: 'infra-image-rebuild',
    disabled: busy,
    on: {
      click: async () => {
        rebuild.disabled = true;
        const r = await api('POST', 'infra/image/rebuild');
        if (r.status === 202) return reload();
        if (r.status !== 401) showBlockMessage(message, `重新构建失败：${blockErrorText(r)}`);
        rebuild.disabled = false;
      },
    },
  }, '重新构建');
  const pkg = infra.agentPackage;
  return [
    kv([
      ['状态', IMAGE_STATES[img.state] ?? String(img.state), 'infra-image-state'],
      ['claude 版本', img.state === 'ready' ? (img.agent?.claudeVersion ?? '') : '', 'infra-image-claude-version'],
      img.state === 'ready' && ['构建时间', fmtLocal(img.agent?.builtAt)],
      img.state === 'building' && ['进度', `正在构建${IMAGE_KINDS[img.kind] ?? String(img.kind)}，阶段：${BUILD_PHASES[img.phase] ?? String(img.phase)}`, 'infra-image-phase'],
      img.state === 'building' && ['开始时间', fmtLocal(img.startedAt)],
      img.state === 'failed' && ['失败原因', preText(img.error)],
      img.state === 'failed' && ['失败时间', fmtLocal(img.at)],
      pkg && ['中转端包版本', pkg.version ?? NO_AGENT_PACKAGE],
    ]),
    el('div', { class: 'actions' }, rebuild),
    message,
  ];
}

function networkView(infra, reload) {
  const net = infra.network;
  const fw = infra.firewall;
  const message = blockMessage();
  const addresses = Array.isArray(infra.hostAddresses) ? infra.hostAddresses : [];
  const reinstall = confirmAction(
    '重新安装网络',
    {
      testid: 'infra-network-reinstall',
      promptTestid: 'infra-network-reinstall-prompt',
      confirmTestid: 'infra-network-reinstall-confirm',
      cancelTestid: 'infra-network-reinstall-cancel',
      prompt: '会让所有 VM 暂时断网',
      confirmLabel: '确认重新安装',
      disabled: net.state === 'installing',
    },
    async () => {
      const r = await api('POST', 'infra/network/reinstall');
      if (r.status === 202) return reload();
      if (r.status !== 401) showBlockMessage(message, `重新安装失败：${blockErrorText(r)}`);
    },
  );
  return [
    kv([
      ['状态', NETWORK_STATES[net.state] ?? String(net.state), 'infra-network-state'],
      net.state === 'failed' && ['错误', preText(net.error)],
      net.state === 'failed' && ['失败时间', fmtLocal(net.at)],
      net.state === 'failed' && typeof net.adminCommand === 'string' && ['以管理员身份运行', preText(net.adminCommand)],
      ['宿主机公网地址（丢弃名单）', addresses.length > 0 ? addresses.join('、') : '无'],
      fw && ['防火墙', FIREWALL_STATES[fw.state] ?? String(fw.state)],
      fw?.state === 'blocked' && ['放行命令（以管理员身份在 PowerShell 里运行）', preText(fw.command)],
      fw?.state === 'error' && ['检查出错的原因', preText(fw.error)],
    ]),
    reinstall,
    message,
  ];
}

/** 镜像和网络两块（同一个 GET infra）。回 true 表示有进行中的事，要再轮询。 */
async function renderInfra(imageBody, networkBody) {
  const r = await api('GET', 'infra');
  if (r.status === 404) {
    replace(imageBody, el('p', { class: 'muted' }, '没有启用 Hyper-V'));
    replace(networkBody, el('p', { class: 'muted' }, '没有启用 Hyper-V'));
    return false;
  }
  if (r.status !== 200 || r.body === null) {
    const text = `读不到状态：${errorText(r)}`;
    replace(imageBody, el('p', { class: 'error' }, text));
    replace(networkBody, el('p', { class: 'error' }, text));
    return false;
  }
  const reload = () => renderAndPoll(() => renderInfra(imageBody, networkBody));
  replace(imageBody, imageView(r.body, reload));
  // 确认框开着时不重画网络这一块，免得确认框被轮询冲掉
  if (byTestId(networkBody, 'infra-network-reinstall-prompt') === null) replace(networkBody, networkView(r.body, reload));
  const img = r.body.image?.state;
  return img === 'building' || img === 'checking' || r.body.network?.state === 'installing';
}

const PUBLIC_ENTRY_STATES = { disabled: '未启用', invalid_binary: 'frpc 校验不通过', starting: '启动中', connected: '已连通', disconnected: '未连通' };

function publicEntryView(view, body) {
  const message = blockMessage();
  const enabled = el('input', { testid: 'public-entry-enabled', name: 'enabled', type: 'checkbox' });
  enabled.checked = view.enabled === true;
  const addr = el('input', { testid: 'public-entry-server-addr', name: 'serverAddr', value: view.serverAddr ?? '', autocomplete: 'off' });
  const port = el('input', { testid: 'public-entry-server-port', name: 'serverPort', type: 'number', min: 1, max: 65535, value: view.serverPort ?? '' });
  const remote = el('input', { testid: 'public-entry-remote-port', name: 'remotePort', type: 'number', min: 1, max: 65535, value: view.remotePort ?? '' });
  // token 只写不读：从不回填，GET 只给 tokenSet
  const token = el('input', { testid: 'public-entry-token', name: 'token', type: 'password', autocomplete: 'new-password', placeholder: view.tokenSet ? '不改就留空' : '' });
  const tokenSet = el('span', { testid: 'public-entry-token-set', class: 'muted' }, view.tokenSet ? '已设置' : '');
  const form = el(
    'form',
    { testid: 'public-entry-form', class: 'inline' },
    el('label', {}, '启用', enabled),
    field('frps 地址', addr),
    field('frps 端口', port),
    el('label', {}, 'token', el('span', { class: 'actions' }, token, tokenSet)),
    field('对外端口', remote),
    el('button', { type: 'submit', testid: 'public-entry-save' }, '保存'),
  );
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const req = { enabled: enabled.checked };
    // 留空的项不发（接口不收 null，留空表示不改）
    if (addr.value.trim() !== '') req.serverAddr = addr.value.trim();
    if (port.value !== '') req.serverPort = Number(port.value);
    if (remote.value !== '') req.remotePort = Number(remote.value);
    if (token.value !== '') req.token = token.value;
    // 成功失败都清掉输入的 token
    token.value = '';
    const r = await api('PUT', 'public-entry', req);
    if (r.status === 200 && r.body !== null) {
      replace(body, publicEntryView(r.body, body));
      return;
    }
    if (r.status !== 401) showBlockMessage(message, `保存失败：${errorText(r)}`);
  });
  const reason = typeof view.reason === 'string' && view.reason !== '' ? view.reason : null;
  return [
    form,
    kv([
      ['状态', PUBLIC_ENTRY_STATES[view.status] ?? String(view.status ?? ''), 'public-entry-status'],
      reason !== null && ['未连通原因', reason, 'public-entry-reason'],
      ['公网地址', view.publicUrl ?? ''],
    ]),
    message,
  ];
}

async function renderPublicEntry(body) {
  const r = await api('GET', 'public-entry');
  if (r.status === 404) return replace(body, el('p', { class: 'muted' }, '不可用'));
  if (r.status !== 200 || r.body === null) return replace(body, el('p', { class: 'error' }, `读不到公网入口：${errorText(r)}`));
  replace(body, publicEntryView(r.body, body));
}

const CLIENT_PACKAGE_STATES = { idle: '这次启动以来没有生成过', building: '生成中', succeeded: '成功', failed: '失败' };

/** 使用端安装包这一块。回 true 表示正在生成，要再轮询。 */
async function renderClientPackage(body) {
  const r = await api('GET', 'client-package');
  if (r.status === 404) {
    replace(body, el('p', { class: 'muted' }, '不可用'));
    return false;
  }
  if (r.status !== 200 || r.body === null) {
    replace(body, el('p', { class: 'error' }, `读不到安装包的状态：${errorText(r)}`));
    return false;
  }
  const s = r.body;
  const message = blockMessage();
  const reload = () => renderAndPoll(() => renderClientPackage(body));
  const build = el('button', {
    type: 'button',
    disabled: s.state === 'building',
    on: {
      click: async () => {
        build.disabled = true;
        const b = await api('POST', 'client-package/build');
        if (b.status === 202) return reload();
        if (b.status !== 401) showBlockMessage(message, `生成失败：${blockErrorText(b)}`);
        build.disabled = false;
      },
    },
  }, '生成');
  const c = s.current;
  replace(
    body,
    c
      ? [
          c.outdated ? el('p', { class: 'warning' }, '安装包已过期，请重新生成') : null,
          kv([
            ['文件', c.fileName],
            ['地址', c.url],
            ['CA 指纹', el('span', { class: 'link-text' }, c.caFingerprint)],
            ['使用端版本', c.clientVersion],
            ['生成时间', fmtLocal(c.builtAt)],
          ]),
        ]
      : el('p', { class: 'muted' }, '还没有安装包'),
    kv([
      ['最近一次生成', CLIENT_PACKAGE_STATES[s.state] ?? String(s.state)],
      ['现在生成会用的地址', s.wouldUse?.url ?? '取不到（先启用公网入口，或在设置里给使用端入口填主机名）'],
      s.state === 'failed' && s.failure && ['失败时间', fmtLocal(s.failure.at)],
      s.state === 'failed' && s.failure && ['最后几行输出', preText(Array.isArray(s.failure.lines) ? s.failure.lines.join('\n') : '')],
    ]),
    el('div', { class: 'actions' }, build, c ? linkTo('/admin/api/client-package/download', { download: true }, '下载') : null),
    message,
  );
  return s.state === 'building';
}

const BACKUP_ERRORS = { no_space: '磁盘空间不够', permission: '没有权限', acl: '设不了备份目录的访问权限', io: '读写出错' };

/** 备份这一块。回 true 表示正在备份，要再轮询。 */
async function renderBackup(body) {
  const r = await api('GET', 'backup');
  if (r.status === 404) {
    replace(body, el('p', { class: 'muted' }, '不可用'));
    return false;
  }
  if (r.status !== 200 || r.body === null) {
    replace(body, el('p', { class: 'error' }, `读不到备份的状态：${errorText(r)}`));
    return false;
  }
  const s = r.body;
  const message = blockMessage();
  const reload = () => renderAndPoll(() => renderBackup(body));
  const run = el('button', {
    type: 'button',
    disabled: s.running === true,
    on: {
      click: async () => {
        run.disabled = true;
        const b = await api('POST', 'backup/run');
        if (b.status === 202) return reload();
        if (b.status !== 401) showBlockMessage(message, `备份失败：${blockErrorText(b)}`);
        run.disabled = false;
      },
    },
  }, '立即备份');
  const last = s.last;
  const errText = (code) => (typeof code === 'string' ? `${BACKUP_ERRORS[code] ?? '出错'}（${code}）` : '');
  replace(
    body,
    kv([
      ['最近一次', last ? fmtLocal(last.at) : '还没有备份过'],
      last && ['结果', last.ok ? '成功' : '失败'],
      last && !last.ok && ['错误类别', errText(last.error)],
      last?.ok && typeof last.name === 'string' && ['文件', last.name],
      last?.ok && typeof last.sizeBytes === 'number' && ['大小', `${fmtNum(last.sizeBytes)} 字节`],
      s.running === true && ['现在', '正在备份'],
      ['目录', s.dir ?? ''],
      ['下次', fmtLocal(s.nextAt)],
    ]),
    el('div', { class: 'actions' }, run),
    message,
  );
  return s.running === true;
}

async function infraPage() {
  const image = infraBlock('infra-image', '镜像');
  const network = infraBlock('infra-network', '网络');
  const publicEntry = infraBlock(undefined, '公网入口');
  const clientPackage = infraBlock('infra-client-package', '使用端安装包');
  const backup = infraBlock('infra-backup', '备份');
  // 五块各读各的接口，一块失败（包括接口回了认不出的形状）不影响别的块
  const guard = (p, ...bodies) =>
    p.catch((err) => {
      for (const b of bodies) replace(b, el('p', { class: 'error' }, `显示出错：${err instanceof Error ? err.message : String(err)}`));
    });
  await Promise.all([
    guard(renderAndPoll(() => renderInfra(image.body, network.body)), image.body, network.body),
    guard(renderPublicEntry(publicEntry.body), publicEntry.body),
    guard(renderAndPoll(() => renderClientPackage(clientPackage.body)), clientPackage.body),
    guard(renderAndPoll(() => renderBackup(backup.body)), backup.body),
  ]);
  return el('section', {}, el('h2', {}, '基础设施'), image.section, network.section, publicEntry.section, clientPackage.section, backup.section);
}

// ---- 设置 ----

const SETTING_LABELS = {
  'agentEntry.host': '中转端入口：监听地址',
  'agentEntry.port': '中转端入口：端口',
  'agentEntry.extraHostnames': '中转端入口：证书里另加的主机名（逗号分隔）',
  'clientEntry.host': '使用端入口：监听地址',
  'clientEntry.port': '使用端入口：端口',
  'clientEntry.hostnames': '使用端入口：证书里另加的主机名（逗号分隔）',
  'admin.host': '后台：监听地址（固定）',
  'admin.port': '后台：端口',
  'audit.retentionDays': '审计保留天数',
  'reclaim.idleMs': '空闲回收（毫秒，0 为永不）',
  'reclaim.unattendedMs': '无人连接回收（毫秒，0 为永不）',
  'limits.client.bytesPerSec': '使用端限速：每秒字节',
  'limits.client.bytesBurst': '使用端限速：字节突发',
  'limits.client.framesPerSec': '使用端限速：每秒帧数',
  'limits.client.framesBurst': '使用端限速：帧突发',
  'limits.client.maxConnections': '使用端：每个子账号的连接数上限',
  'hyperv.enabled': 'Hyper-V：启用（改了要重启）',
  'hyperv.vmRoot': 'Hyper-V：VM 根目录（留空为数据目录下的 vms；改了要重启，有 VM 时不能改）',
  'hyperv.imageCache': 'Hyper-V：镜像缓存目录（留空为数据目录下的 images；改了要重启）',
  'hyperv.uplinkSwitch': 'Hyper-V：上行交换机名（改了要重启）',
  'agentEntry.allowFrom': '中转端入口：来源限制（vm-network 只接 VM 网络，any 不限）',
  'upgrade.auto': '自动升级中转端（没有对话在跑时）',
  'login.ipAttemptsPerMinute': '每个地址每分钟的登录尝试次数（1 到 600）',
  'backup.hour': '备份：每天几点（0 到 23，本地时间）',
  'backup.keepDays': '备份：保留天数（1 到 365）',
  'backup.dir': '备份：目录（留空为数据目录下的 backups）',
};

async function settingsPage() {
  const r = await call('GET', 'settings');
  if (r === null) return el('section', {}, el('h2', {}, '设置'));
  let current = r.settings;
  const restart = el('p', { testid: 'settings-restart-required', class: 'warning', hidden: !r.restartRequired }, '监听或证书相关的设置改过了，重启管理端后生效');
  const inputs = Object.entries(current).map(([key, value]) => {
    const input = Array.isArray(value)
      ? el('input', { name: key, value: value.join(', ') })
      : typeof value === 'number'
        ? el('input', { name: key, type: 'number', value: String(value), min: 0 })
        : el('input', { name: key, value: String(value), disabled: key === 'admin.host' });
    return field(SETTING_LABELS[key] ?? key, input);
  });
  const parse = (key, raw) => {
    const old = current[key];
    if (Array.isArray(old)) return raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
    if (typeof old === 'number') return Number(raw);
    return raw;
  };
  const form = el('form', { testid: 'settings-form', class: 'panel' }, inputs, el('button', { type: 'submit', testid: 'settings-save' }, '保存'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const data = new FormData(form);
    const changed = {};
    for (const [key, raw] of data.entries()) {
      const v = parse(key, String(raw));
      if (JSON.stringify(v) !== JSON.stringify(current[key])) changed[key] = v;
    }
    if (Object.keys(changed).length === 0) return;
    const s = await call('PUT', 'settings', changed);
    if (s === null) return;
    current = s.settings;
    restart.hidden = !s.restartRequired;
  });
  return el(
    'section',
    {},
    el('h2', {}, '设置'),
    restart,
    form,
    el('p', {}, linkTo('/admin/api/ca.crt', { testid: 'ca-download', download: 'deepsea-ca.crt' }, '下载 CA 证书'), el('span', { class: 'muted' }, '（发给使用端的人导入）')),
  );
}

// ---- 管理员 ----

async function adminsPage() {
  const holder = el('div');
  const refresh = async () => {
    const r = await call('GET', 'admins');
    if (r === null) return;
    const rows = r.admins.map((a) =>
      el(
        'tr',
        { testid: 'admin-row', id: a.id },
        el('td', {}, a.username),
        el('td', {}, fmtTime(a.createdAt)),
        el('td', {}, el('button', {
          type: 'button',
          testid: 'admin-delete',
          on: {
            click: async () => {
              if ((await call('DELETE', `admins/${a.id}`)) !== null) await refresh();
            },
          },
        }, '删除')),
      ),
    );
    replace(holder, table('admin-list', ['用户名', '创建时间', '操作'], rows));
  };
  const createForm = inlineForm(
    'admin-create-form',
    [
      field('用户名', el('input', { testid: 'admin-create-username', name: 'username', required: true, autocomplete: 'off' })),
      field('密码', el('input', { testid: 'admin-create-password', name: 'password', type: 'password', required: true, autocomplete: 'new-password' })),
    ],
    el('button', { type: 'submit', testid: 'admin-create-submit' }, '新建管理员'),
    async (data) => {
      if ((await call('POST', 'admins', { username: String(data.get('username')), password: String(data.get('password')) })) === null) return false;
      await refresh();
      return true;
    },
  );
  const done = el('p', { class: 'muted', hidden: true }, '密码已修改');
  const passwordForm = inlineForm(
    'password-form',
    [
      field('原密码', el('input', { testid: 'password-old', name: 'oldPassword', type: 'password', required: true, autocomplete: 'current-password' })),
      field('新密码', el('input', { testid: 'password-new', name: 'newPassword', type: 'password', required: true, autocomplete: 'new-password' })),
    ],
    el('button', { type: 'submit', testid: 'password-submit' }, '改密码'),
    async (data) => {
      const ok = (await call('POST', 'password', { oldPassword: String(data.get('oldPassword')), newPassword: String(data.get('newPassword')) })) !== null;
      done.hidden = !ok;
      // 成功失败都清掉输入的密码
      return true;
    },
  );
  await refresh();
  return el('section', {}, el('h2', {}, '管理员'), createForm, holder, el('h2', {}, '改自己的密码'), passwordForm, done);
}

// ---- 路由 ----

const page = $('page');

/** 各页的渲染函数：返回要放进 #page 的元素。 */
const PAGES = {
  '': homePage,
  vms: vmsPage,
  subs: subsPage,
  audit: auditPage,
  usage: usagePage,
  alerts: alertsPage,
  infra: infraPage,
  settings: settingsPage,
  admins: adminsPage,
};

/** 每次切页加一；渲染完时已经切到别的页就丢掉结果。 */
let routeSeq = 0;

async function route() {
  if (appView.hidden) return;
  const seq = ++routeSeq;
  clearSignInTimer();
  clearInfraTimers();
  clearError();
  const name = location.hash.replace(/^#\/?/, '');
  const render = Object.hasOwn(PAGES, name) ? PAGES[name] : PAGES[''];
  const node = await render();
  if (seq !== routeSeq || appView.hidden) return;
  replace(page, node);
}

window.addEventListener('hashchange', () => void route());

// ---- 启动：有会话就进后台，否则显示登录表单 ----

const me = await api('GET', 'me');
if (me.status === 200) await enterApp(me.body);
else showLogin();
