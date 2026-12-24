// Moor 管理后台的网页（p2-manager design.md 决策 7「网页」）。原生 ES 模块，不打包，由后台直接提供。
// - 数据一律经 dom.js（textContent / createElement）放进页面，不用 innerHTML：审计正文、VM 名、健康信息都可能来自子账号。
// - 授权链接经 dom.js 的 linkTo 建：先按决策 12 的规则校验，过了才设 href；不过时只显示文字。
// - fetch 统一带 X-Moor-Admin: 1，同源；会话在 HttpOnly 的 cookie 里，脚本不碰它，也不往 localStorage 里存任何东西。
// - hash 路由：#/、#/vms、#/subs、#/audit、#/usage、#/alerts、#/settings、#/admins（元素的 data-testid 见 manager/test/ui/ids.ts）。
import { el, linkTo, replace, setText } from './dom.js';

const $ = (id) => document.getElementById(id);
const byTestId = (root, id) => root.querySelector(`[data-testid="${id}"]`);

/** 调后台接口：回 {status, body}；网络错误时 status 为 0。会话失效（401 unauthorized）时回到登录表单。 */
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
      vmHealth(vm),
    ];
    if (withActions) cells.push(el('td', {}, vmActions(vm, free, ctx)));
    return el('tr', { testid: 'vm-row', id: vm.id }, cells);
  });
  const headers = ['名字', '状态', '分配给', '在线', '健康'];
  if (withActions) headers.push('操作');
  return table('vm-list', headers, rows);
}

function vmActions(vm, free, ctx) {
  const actions = el('div', { class: 'actions' });
  if (vm.state === 'destroyed') return actions;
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
    const cells = [el('td', { testid: 'sub-username' }, s.username), el('td', { testid: 'sub-status' }, s.disabled ? '已停用' : '启用'), el('td', { testid: 'sub-vm' }, s.vm?.name ?? '')];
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
  const headers = ['用户名', '状态', 'VM'];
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
    el('p', {}, linkTo('/admin/api/ca.crt', { testid: 'ca-download', download: 'moor-ca.crt' }, '下载 CA 证书'), el('span', { class: 'muted' }, '（发给使用端的人导入）')),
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
  settings: settingsPage,
  admins: adminsPage,
};

/** 每次切页加一；渲染完时已经切到别的页就丢掉结果。 */
let routeSeq = 0;

async function route() {
  if (appView.hidden) return;
  const seq = ++routeSeq;
  clearSignInTimer();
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
