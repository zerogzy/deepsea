/* global api, data, save, toast, findSession, currentId, renderSidebar, msgText, live, openSession */
'use strict';

// ---------- 完成提醒 ----------
// 1. 侧栏标记：回复完成 / 出错 / 等你处理时，如果你没在看这个对话（在看别的对话，或软件不在前台），
//    对话前面亮一个点，点开就消失；macOS 程序坞图标上显示还没看的个数。
// 2. 系统通知：按「设置 → 通知」的勾选弹出。

// 你正看着这个对话：软件在前台，而且打开的就是它
const watching = (s) => document.hasFocus() && s.id === currentId;

function updateBadge() {
  api.setBadge((data.sessions || []).filter((x) => x.unread).length);
}

function markUnread(s, kind) {
  if (watching(s)) return;
  s.unread = kind;
  updateBadge();
  save();
  renderSidebar();
}

function clearUnread(id) {
  const s = findSession(id);
  if (!s || !s.unread) return;
  delete s.unread;
  updateBadge();
  save();
}

// 回到软件时，正开着的那个对话就算看过了
window.addEventListener('focus', () => {
  const s = currentId && findSession(currentId);
  if (s && pendingFresh(s)) { seePending(s); renderSidebar(); }
  if (s && s.unread) { clearUnread(s.id); renderSidebar(); }
});

// 系统通知：你没在看这个对话（软件在后台，或者在看别的对话）时弹，点一下打开它
// 默认三种都发（规格「通知」：一轮结束或出现待回答的请求都要通知），设置里可以单独关
const SYS_DEFAULT = { ask: true, done: true, error: true };
const sysCfg = () => ({ ...SYS_DEFAULT, ...((data.settings && data.settings.sysNotify) || {}) });
function sysNotify(s, kind, status, detail) {
  if (watching(s) || !sysCfg()[kind]) return;
  const d = String(detail || '').replace(/\s+/g, ' ').trim();
  api.notifySystem({ title: s.title || '新对话', body: status + (d ? '\n' + d.slice(0, 160) : ''), sid: s.id, kind });
}
api.onNotifyOpen((sid) => { if (findSession(sid)) openSession(sid); });

// 系统通知发不出来时的退路（主进程已让任务栏闪烁）：回到软件时在应用内提示一次。几条一起失败时，等你回答的优先
const NOTICE_TEXT = { ask: '有一个请求在等你回答', error: '有对话回复出错了', done: '有对话回复完了' };
const NOTICE_RANK = { ask: 3, error: 2, done: 1 };
let missedNotice = '';
function showMissedNotice() {
  if (!missedNotice || !document.hasFocus()) return;
  toast(NOTICE_TEXT[missedNotice], 6000);
  missedNotice = '';
}
api.onNotifyFailed(({ kind }) => {
  const k = NOTICE_TEXT[kind] ? kind : 'ask';
  if (!missedNotice || NOTICE_RANK[k] > NOTICE_RANK[missedNotice]) missedNotice = k;
  showMissedNotice();
});
window.addEventListener('focus', showMissedNotice);

// 一轮回复结束（不含自己点的停止）
function runFinished(s, msg) {
  const kind = msg.error ? 'error' : 'done';
  const reply = kind === 'error' ? msg.error : typeof msgText === 'function' ? msgText(msg) : '';
  sysNotify(s, kind, kind === 'error' ? '回复出错了' : '回复完成', reply);
  markUnread(s, kind);
}

// 回复过程中需要你处理：Claude 在等你做选择（ask），或者要你去浏览器授权（auth）
// ---------- 等你做选择 ----------
// 回复进行中、最近的回复里有还没回答的提问 / 还没批准的计划：侧栏这一行一直闪，点开看过后不闪，只留「待选择」标记，回答完消失
function pendingOf(s) {
  if (!s || !live[s.id]) return null;
  for (let i = s.messages.length - 1; i >= Math.max(0, s.messages.length - 4); i--) {
    const m = s.messages[i];
    if (m.role !== 'assistant') continue;
    for (const b of m.blocks || []) {
      if (b.ask && b.ask.state === 'pending') return { kind: 'ask', id: b.ask.requestId };
      if (b.plan && b.plan.state === 'pending') return { kind: 'plan', id: b.plan.requestId };
      if (b.perm && b.perm.state === 'pending') return { kind: 'perm', id: b.perm.requestId };
    }
  }
  return null;
}
// 还没点开看过的（要闪）
function pendingFresh(s) {
  const p = pendingOf(s);
  return p && s.pendingSeen !== p.id ? p : null;
}
function seePending(s) {
  const p = pendingOf(s);
  if (p && s.pendingSeen !== p.id) { s.pendingSeen = p.id; save(); }
}

// 顶栏提醒：别的对话在等你
function renderPendingChip() {
  const chip = document.querySelector('#pending-chip');
  if (!chip) return;
  const list = (data.sessions || []).filter((x) => x.id !== currentId && pendingOf(x));
  chip.classList.toggle('hidden', !list.length);
  if (!list.length) return;
  const p = pendingOf(list[0]);
  // 顶栏位置紧：只留一个圆点和两三个字，具体是哪个对话、有几个放在悬停提示里
  const what = (k) => (k === 'plan' ? '等你批准计划' : k === 'perm' ? '等你允许操作' : '等你选择');
  const srvName = (x) => { const sv = x.serverId && x.serverId !== data.currentServer && (data.servers || []).find((y) => y.id === x.serverId); return sv ? `（在「${sv.name || '另一台服务器'}」上，点了会切过去）` : ''; };
  chip.innerHTML = `<i></i><span>${list.length > 1 ? '等你处理' : what(p.kind)}</span>`;
  chip.title = list.map((x) => `「${x.title || '新对话'}」${what(pendingOf(x).kind)}${srvName(x)}`).join('\n');
  chip.onclick = () => openSession(list[0].id);
}

function needsAttention(s, msg, type, detail) {
  sysNotify(s, 'ask', type === 'auth' ? '需要你在浏览器里完成授权' : type === 'plan' ? '计划写好了，等你批准' : type === 'perm' ? '有一步操作等你允许' : '在等你做选择', type === 'auth' ? '' : detail);
  if (watching(s)) seePending(s);
  else api.attention();
  markUnread(s, 'ask');
  renderSidebar();
}

// 设置 → 通知
const notifyView = {
  open(pane) {
    this.pane = pane;
    this.render();
  },

  render() {
    const pane = this.pane;
    pane.innerHTML = `
      <div class="nt-sec">完成提醒</div>
      <p class="help">你没在看的对话有了结果，侧栏里它前面亮一个点：<b>绿</b> 完成 · <b>红</b> 出错 · <b>橙</b> 等你处理。点开就消失${api.platform === 'darwin' ? '；程序坞图标上显示还没看的个数' : ''}。</p>
      <div class="nt-sec">系统通知</div>
      <p class="help">软件在后台或你在看别的对话时，${api.platform === 'darwin' ? '屏幕右上角' : '屏幕右下角'}弹一条系统通知，点一下直接打开那个对话。${api.platform === 'darwin' ? '第一次弹时 macOS 会问要不要允许。' : ''}</p>
      <div class="nt-checks nt-sys">
        <label class="check"><input type="checkbox" data-s="ask" ${sysCfg().ask ? 'checked' : ''} /> 需要我处理（等我做选择、批准计划、允许操作、去浏览器授权）</label>
        <label class="check"><input type="checkbox" data-s="done" ${sysCfg().done ? 'checked' : ''} /> 回复完成</label>
        <label class="check"><input type="checkbox" data-s="error" ${sysCfg().error ? 'checked' : ''} /> 回复出错</label>
      </div>
      <div class="nt-test"><button class="btn" id="nt-sys-test">弹一条试试</button></div>`;

    pane.querySelectorAll('.nt-sys input').forEach((i) => (i.onchange = () => { data.settings.sysNotify = { ...sysCfg(), [i.dataset.s]: i.checked }; save(); }));
    pane.querySelector('#nt-sys-test').onclick = () => api.notifySystem({ title: 'Claude 远程助手', body: '系统通知可以正常显示。之后需要你处理时会这样提醒你。', sid: currentId });
  },
};

