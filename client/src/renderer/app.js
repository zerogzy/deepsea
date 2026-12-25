/* global api, marked, DOMPurify, icon, hydrateIcons */
'use strict';

// ---------- 状态 ----------
let data = { settings: {}, groups: [], sessions: [], ui: {} };
let currentId = null;     // 当前打开的对话
let newChatGroup = null;  // 新对话要放进的分组
let newChatCaps = null;   // 新对话发出第一条消息前在「能力」面板里做的选择
let searchText = '';
const live = {};          // sessionId -> { thinking }
let composerSegs = []; // 输入框里在主输入框之前的内容，按先后顺序：{k:'q',text} 引用卡片 / {k:'t',text} 引用前后写的文字
let pending = [];         // 输入框里待发送的附件

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html != null) n.innerHTML = html;
  return n;
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => crypto.randomUUID();
const findSession = (id) => data.sessions.find((s) => s.id === id);
const findGroup = (id) => data.groups.find((g) => g.id === id);
// 分组按服务器各管各的：每个分组记着属于哪台服务器，侧栏只显示当前这台的（没记服务器的老分组当成大家共有，启动时会拆开，见 init）
const groupsHere = () => data.groups.filter((g) => !g.serverId || !data.currentServer || g.serverId === data.currentServer);

// 存盘：设置和对话列表存在 data.json，每个对话的消息单独存一个文件，只写有变化的那几个
// （几十 MB 的历史不再每次整份复制、整份写盘；回复过程中每 0.4 秒只写正在回复的那个对话）。
// 有变化 = save(sid) 点名的 / 正在回复的 / 收到过事件的对话，或者消息条数、最后一条、整个数组换了的对话。
// 原地改了某条消息里的内容（回答提问、批准计划、停止任务…）要用 save(那个对话的 id)；只改设置、标题、分组之类的用 save()，
// 不会再把正在看的大对话整份重写一遍
let saveTimer = null;
let saveWaitFrom = 0; // 这一批改动从什么时候开始等着存：一直有新改动也最多拖 2 秒
const dirtySids = new Set();
const savedShape = new Map(); // 对话 id -> 上次存盘时的 { arr, len, last }
const markDirty = (sid) => { if (sid) dirtySids.add(sid); };
function save(sid) {
  markDirty(sid);
  for (const id of Object.keys(live)) markDirty(id);
  if (!saveTimer) saveWaitFrom = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, Math.max(0, Math.min(400, saveWaitFrom + 2000 - Date.now())));
}
function savePayload() {
  const msgs = {};
  const sessions = data.sessions.map((x) => {
    const m = x.messages || [];
    const last = m[m.length - 1];
    const shape = savedShape.get(x.id);
    if (dirtySids.has(x.id) || !shape || shape.arr !== m || shape.len !== m.length || shape.last !== last) {
      // 在这边转成 JSON 再编码成 UTF-8 字节交给主进程：比跨进程复制整个消息数组快好几倍，主进程也不用再编码，写出的内容不变
      msgs[x.id] = new TextEncoder().encode(JSON.stringify(m));
      savedShape.set(x.id, { arr: m, len: m.length, last });
    }
    const { messages, ...rest } = x;
    return rest;
  });
  dirtySids.clear();
  return { meta: { ...data, sessions }, msgs, ids: data.sessions.map((x) => x.id) };
}
function flushSave() {
  saveTimer = null;
  api.saveData(savePayload());
}
// 关窗口时还有没存的（排着的存盘，或者回复到一半、还没存过的内容）：同步存完再走
window.addEventListener('beforeunload', () => {
  if (!saveTimer && !dirtySids.size) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  api.saveDataSync(savePayload());
});

function toast(text, ms = 2600) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), ms);
}

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fmtTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

// ---------- Markdown ----------
marked.setOptions({ gfm: true, breaks: true });
// 两处对中文不友好的默认规则：
// 1. GFM 允许单个 ~ 表示删除线，「7/1~8/13」「6~9 月」两个 ~ 之间的内容会被划掉吞掉 —— 只认 ~~ 双波浪线；
// 2. CommonMark 规定 ** 前是标点、后是文字时不算加粗结束，「**结论。**后面的话」会原样显示星号 —— 只要成对就加粗
marked.use({
  tokenizer: {
    del(src) {
      const m = /^~~(?=\S)([\s\S]*?\S)~~(?!~)/.exec(src);
      if (m) return { type: 'del', raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
      return undefined; // 单个 ~ 当普通字符
    },
  },
  extensions: [{
    name: 'cjkStrong',
    level: 'inline',
    start(src) { const i = src.indexOf('**'); return i < 0 ? undefined : i; },
    tokenizer(src) {
      const m = /^\*\*(?![\s*])([^*\n]*?[^\s*])\*\*(?!\*)/.exec(src);
      if (m) return { type: 'strong', raw: m[0], text: m[1], tokens: this.lexer.inlineTokens(m[1]) };
      return undefined;
    },
  }],
});
// 回复里的图片只显示本地的（data:、本机 file:）。http(s) 图片换成指向它的链接，点击走 shell.openExternal；
// 其他地址（file://主机 这类 UNC 路径、协议相对地址等）只留文字，不加载也不给链接。
// Markdown 图片和 HTML <img> 都经 marked 变成 <img>，这里一处统一处理（DOMPurify 解析在惰性文档里，不会先发请求）
function imageReplacement(node) {
  const src = node.getAttribute('src') || '';
  let url = null;
  try { url = new URL(src, document.baseURI); } catch { url = null; }
  if (url && (url.protocol === 'data:' || (url.protocol === 'file:' && url.hostname === '' && !src.startsWith('//')))) return null;
  const label = `[图片] ${node.getAttribute('alt') || ''}`.trimEnd();
  if (url && (url.protocol === 'http:' || url.protocol === 'https:')) {
    const a = document.createElement('a');
    a.setAttribute('href', url.href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.setAttribute('data-testid', 'message-link');
    a.textContent = label;
    return a;
  }
  return document.createTextNode(label);
}
// img 的 src 之外，还能引用 file://主机/ 这类地址的写法（CSP 的 img-src、media-src 放行 file:）：style 里的 url()、
// srcset、background、poster 属性，video、audio、source、picture、input 标签，一律去掉（p2-manager 第 1 轮审查 D2）。
// marked 产出的 Markdown 不用这些（表格对齐用 align 属性）；表格列宽、代码块按钮的样式都是消毒之后由脚本加的
const MD_PURIFY = {
  FORBID_ATTR: ['style', 'srcset', 'background', 'poster'],
  // svg、math：DOMPurify 默认放行 svg 里的 <image href>、<use href>，相对地址 //主机/ 同样会解析成 file://主机/
  FORBID_TAGS: ['video', 'audio', 'source', 'picture', 'input', 'svg', 'math'],
};
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'IMG') {
    const r = imageReplacement(node);
    if (r) node.replaceWith(r);
    return;
  }
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
    node.setAttribute('data-testid', 'message-link');
  }
});

// 解析好的 HTML 按原文缓存：流式回复每次重画整条消息，前面没变的段落不用再解析、消毒一遍（长回复里占了重画的大头）。
// 解析结果只由原文决定，缓存命中和重新解析完全一样；按总字数限量（约几 MB），超了先丢最久没用的
const mdCache = new Map();
let mdCacheSize = 0;
let mdLastKey = '';
const MD_CACHE_MAX = 2e6;
function mdHtml(text) {
  let html = mdCache.get(text);
  if (html !== undefined) {
    mdCache.delete(text);
    mdCache.set(text, html);
    return html;
  }
  html = DOMPurify.sanitize(marked.parse(text), MD_PURIFY);
  const n = text.length + html.length;
  if (n > MD_CACHE_MAX / 4) return html;
  // 正在流式输出的那段每次都比上次长一点：上一版没用了，不留着占地方
  if (mdLastKey && text.startsWith(mdLastKey) && mdCache.has(mdLastKey)) {
    mdCacheSize -= mdLastKey.length + mdCache.get(mdLastKey).length;
    mdCache.delete(mdLastKey);
  }
  mdLastKey = text;
  mdCache.set(text, html);
  mdCacheSize += n;
  for (const [k, v] of mdCache) {
    if (mdCacheSize <= MD_CACHE_MAX) break;
    mdCache.delete(k);
    mdCacheSize -= k.length + v.length;
  }
  return html;
}

function renderMarkdown(text) {
  const div = el('div', 'md');
  // 换行（<br>）后补一个换行符：复制、读取文字时保留分行，显示不变
  div.innerHTML = mdHtml(text || '').replace(/<br\s*\/?>(?!\n)/g, '<br>\n');
  // 复制按钮放在代码块外层：代码块横向滚动时按钮固定在右上角
  div.querySelectorAll('pre').forEach((pre) => {
    const wrap = el('div', 'code-wrap');
    pre.replaceWith(wrap);
    wrap.appendChild(pre);
    const b = el('button', 'copy-code', '复制');
    b.onclick = () => {
      navigator.clipboard.writeText(pre.textContent.trimEnd());
      b.textContent = '已复制';
      setTimeout(() => (b.textContent = '复制'), 1200);
    };
    wrap.appendChild(b);
  });
  // 表格外包一层横向滚动，列宽可以拖动
  div.querySelectorAll('table').forEach((t) => {
    const wrap = el('div', 'table-wrap');
    t.replaceWith(wrap);
    wrap.appendChild(t);
    makeTableResizable(t);
  });
  if (typeof linkifyPaths === 'function') linkifyPaths(div);
  return div;
}

// ---------- 侧栏 ----------
// groupId：分组；'__pinned' 是置顶区（置顶的对话只出现在这里，不在原分组里重复）；
// '__history' 是「历史版本」：编辑前、回退前另存的那份，和从这里分出来还没用过的分支。都还记着原来的分组，
// 在里面接着发消息、或者移到别的分组，就回到正常列表
const HISTORY = '__history';
function sortedSessions(groupId) {
  const pinnedArea = groupId === '__pinned';
  const histArea = groupId === HISTORY;
  return data.sessions
    .filter((s) => typeof sessionOnCurrentServer !== 'function' || sessionOnCurrentServer(s))
    .filter((s) => (histArea ? !!s.history : s.history ? false : pinnedArea ? !!s.pinned : !s.pinned && (s.groupId || null) === groupId))
    .filter((s) => !searchText || (s.title || '').toLowerCase().includes(searchText))
    // 没拖动排过的（新对话、刚发过消息的）在最上面，按最近活动时间排；拖动排过的按你放的位置
    .sort((a, b) => {
      const ha = a.order != null;
      const hb = b.order != null;
      if (ha !== hb) return ha ? 1 : -1;
      return ha ? a.order - b.order : b.updatedAt - a.updatedAt;
    });
}

// 刚发了消息：回到所在列表的最上面（去掉手动排的位置，按时间排）
function bumpSession(s) {
  if (!s) return;
  delete s.order;
  s.updatedAt = Date.now();
}

function togglePin(sid) {
  const s = findSession(sid);
  if (!s) return;
  s.pinned = !s.pinned;
  delete s.history;
  delete s.order;
  save();
  renderSidebar();
  toast(s.pinned ? '已置顶' : '已取消置顶');
}

// 把对话 sid 拖到 targetSid 的前面（after=false）或后面，必要时顺带移进目标所在的分组 / 置顶区
function reorderSession(sid, targetSid, after) {
  const s = findSession(sid);
  const t = findSession(targetSid);
  if (!s || !t || s === t) return;
  const gid = t.pinned ? '__pinned' : t.groupId || null;
  const list = sortedSessions(gid).filter((x) => x !== s);
  list.splice(list.indexOf(t) + (after ? 1 : 0), 0, s);
  if (t.pinned) s.pinned = true;
  else { s.pinned = false; s.groupId = gid; }
  list.forEach((x, i) => { x.order = i; });
  save();
  renderSidebar();
}

// 分组开合动画（和 Tacivan 的侧栏一样）：高度每帧走剩下距离的 26%，先快后慢，约 0.2 秒；
// 下面的分组跟着被推开 / 拉回，内容不跟着滑动，像拉开一个抽屉
function animateHeight(box, from, to, done) {
  cancelAnimationFrame(box._anim);
  let h = from;
  box.style.overflow = 'hidden';
  box.style.height = h + 'px';
  const step = () => {
    const diff = to - h;
    if (Math.abs(diff) < 0.6) {
      box.style.height = '';
      box.style.overflow = '';
      if (done) done();
      return;
    }
    h += diff * 0.26;
    box.style.height = h + 'px';
    box._anim = requestAnimationFrame(step);
  };
  box._anim = requestAnimationFrame(step);
}

function toggleSection(sec, g) {
  const body = g.querySelector('.group-body');
  const opening = !g.classList.contains('open');
  if (sec.id === '__pinned') data.ui.pinnedCollapsed = !opening;
  else if (sec.id === HISTORY) data.ui.historyOpen = opening;
  else if (sec.isGroup) findGroup(sec.id).collapsed = !opening;
  else data.ui.ungroupedCollapsed = !opening;
  save();
  foldGroup(g, opening);
}

// 侧栏里所有「点标题展开 / 收起」都走这一个（默认主题的分组、雾灰主题的时间段和「我的分组」）：
// 改 open 标记、放高度动画、放完再整个重画。别处不要再各写一遍
function foldGroup(g, opening) {
  const body = g.querySelector('.group-body');
  g.classList.toggle('open', opening);
  if (searchText || !body) return renderSidebar();
  // 动画放到一半时别的地方又要重画侧栏（切换服务器后会连着刷新几次），动画就被打断成「瞬间出现」：放完再画
  const nu = typeof newUi !== 'undefined' ? newUi : null;
  renderSidebar.animAt = Date.now();
  if (nu) nu._anim = Date.now();
  const end = () => { body.style.display = ''; renderSidebar.animAt = 0; if (nu) { nu._anim = 0; nu._dirty = false; } renderSidebar(); };
  body.style.display = 'block';
  // 动画只走「屏幕上看得见的那一截」：一个分段里有几十条对话时，整段高度比列表本身还高，
  // 按整段高度去放的话第一帧就蹿出去两三百像素，看着像瞬间弹开，和只有几条的分段不是一个手感
  const tree = document.querySelector('#tree');
  const vis = tree ? Math.max(80, tree.getBoundingClientRect().bottom - body.getBoundingClientRect().top) : Infinity;
  const h = Math.min(body.scrollHeight, vis);
  if (opening) animateHeight(body, 0, h, end);
  else animateHeight(body, h, 0, end);
}

// 分组里还没看的对话：取最要紧的那种（出错 > 等你处理 > 完成）
function unreadOf(list) {
  const u = list.filter((x) => x.unread && !live[x.id]);
  if (!u.length) return null;
  const kind = u.some((x) => x.unread === 'error') ? 'error' : u.some((x) => x.unread === 'ask') ? 'ask' : 'done';
  return { n: u.length, kind };
}

// 侧栏每次都整个重画，圆点、转圈这些循环动画会从头开始播、互相也不同步。
// 用「页面打开以来的时间」算出动画当前该在哪一拍，把它当成负的延迟写进去：重画后接着原来的拍子走，所有点也一起呼吸
const animPhase = (period) => `--anim-ph:${-(performance.now() % period).toFixed(0)}ms`;
function renderSidebar() {
  if (renderSidebar.animAt && Date.now() - renderSidebar.animAt < 700) return;
  // 新界面：底部账号栏跟着刷新；对话列表按时间自动分段时走 newui.js
  document.body.classList.toggle('list-time', typeof newUi !== 'undefined' && newUi.timeList());
  if (typeof newUi !== 'undefined' && newUi.on()) { newUi.renderAcct(); if (newUi.timeList()) return newUi.renderSidebar(); }
  const tree = $('#tree');
  const keepScroll = tree.scrollTop;
  tree.innerHTML = '';
  const sections = [];
  if (sortedSessions('__pinned').length) sections.push({ id: '__pinned', name: '置顶', open: !data.ui.pinnedCollapsed, isGroup: false, pinned: true });
  sections.push(...groupsHere().map((g) => ({ id: g.id, name: g.name, open: !g.collapsed, isGroup: true })));
  sections.push({ id: null, name: groupsHere().length ? '未分组' : '对话', open: !data.ui.ungroupedCollapsed, isGroup: false });
  // 历史版本放最后，默认收起；正在看的那个在里面时自动展开
  const hist = sortedSessions(HISTORY);
  if (hist.length) sections.push({ id: HISTORY, name: '历史版本', open: !!data.ui.historyOpen || hist.some((x) => x.id === currentId), isGroup: false, history: true });

  for (const sec of sections) {
    const list = sortedSessions(sec.id);
    if (searchText && !list.length) continue;
    const open = searchText ? true : sec.open;
    const g = el('div', 'group' + (open ? ' open' : '') + (sec.pinned ? ' pinned' : ''));
    const head = el('div', 'group-head');
    // 有没看过的回复：右边数字换成彩色角标（像聊天软件的未读数），颜色按最要紧的那种
    const un = unreadOf(list);
    const pends = typeof pendingOf === 'function' ? list.filter((x) => pendingOf(x)) : [];
    const badge = pends.length
      ? `<span class="gbadge ask${pends.some((x) => pendingFresh(x)) ? ' blink' : ''}" style="${animPhase(1200)}" title="${pends.length} 个对话在等你做选择">${pends.length}</span>`
      : un
        ? `<span class="gbadge ${un.kind}" title="${un.n} 个对话有新消息还没看">${un.n}</span>`
        : `<span class="count">${list.length || ''}</span>`;
    // 分组标题：文件夹图标（置顶是图钉、未分组是对话图标）+ 加粗名字，组里的对话缩进挂在左边一条竖线上
    const gico = sec.pinned ? 'pin' : sec.history ? 'history' : sec.isGroup ? 'folder' : 'chat';
    // 组里有对话正在跑：名字后面一个转圈 + 个数，折叠着也看得到
    const runs = list.filter((x) => live[x.id]).length;
    const grun = runs ? `<span class="grun" title="${runs} 个对话正在运行"><i style="${animPhase(900)}"></i>${runs > 1 ? runs : ''}</span>` : '';
    head.innerHTML = `<span class="chev">${icon('chevron')}</span><span class="gico${sec.isGroup ? ' grp' : ''}">${icon(gico)}</span><span class="gname">${esc(sec.name)}</span>${grun}${badge}`;
    const acts = el('span', 'gact');
    if (sec.history) head.title = '编辑前、回退前另存的对话，和还没用过的分支。在里面接着发消息就会回到原来的分组';
    if (!sec.pinned && !sec.history) {
      const addBtn = el('button', 'mini-btn', icon('plus'));
      addBtn.title = '在这里新建对话';
      addBtn.onclick = (e) => { e.stopPropagation(); startNewChat(sec.id); };
      acts.appendChild(addBtn);
    }
    if (sec.isGroup) {
      const moreBtn = el('button', 'mini-btn', icon('more'));
      moreBtn.title = '分组操作';
      moreBtn.onclick = (e) => { e.stopPropagation(); groupMenu(sec.id, e); };
      acts.appendChild(moreBtn);
      head.oncontextmenu = (e) => { e.preventDefault(); groupMenu(sec.id, e); };
    }
    if (acts.childNodes.length) head.appendChild(acts);
    head.onclick = () => toggleSection(sec, g);
    // 拖动对话到分组上（拖到「置顶」就是置顶）
    head.ondragover = (e) => { e.preventDefault(); head.classList.add('drop-target'); };
    head.ondragleave = () => head.classList.remove('drop-target');
    // 分组本身可以拖动排序（置顶区、未分组位置固定）
    if (sec.isGroup) {
      head.draggable = true;
      head.ondragstart = (e) => { e.dataTransfer.setData('text/group', sec.id); e.dataTransfer.effectAllowed = 'move'; g.classList.add('dragging'); };
      head.ondragend = () => g.classList.remove('dragging');
    }
    head.addEventListener('dragover', (e) => {
      if (![...e.dataTransfer.types].includes('text/group')) return;
      head.classList.remove('drop-target');
      if (!sec.isGroup) return;
      const r = head.getBoundingClientRect();
      head.classList.toggle('drop-before', e.clientY < r.top + r.height / 2);
      head.classList.toggle('drop-after', e.clientY >= r.top + r.height / 2);
    });
    head.addEventListener('dragleave', () => head.classList.remove('drop-before', 'drop-after'));
    head.ondrop = (e) => {
      e.preventDefault();
      head.classList.remove('drop-target');
      const gid = e.dataTransfer.getData('text/group');
      if (gid) {
        const after = head.classList.contains('drop-after');
        head.classList.remove('drop-before', 'drop-after');
        if (!sec.isGroup || gid === sec.id) return;
        const moving = data.groups.find((x) => x.id === gid);
        if (!moving) return;
        data.groups = data.groups.filter((x) => x !== moving);
        data.groups.splice(data.groups.findIndex((x) => x.id === sec.id) + (after ? 1 : 0), 0, moving);
        save();
        return renderSidebar();
      }
      const sid = e.dataTransfer.getData('text/session');
      if (!sid) return;
      if (sec.pinned) { const x = findSession(sid); if (x && !x.pinned) togglePin(sid); return; }
      if (sec.history) return toHistory(sid);
      const x = findSession(sid);
      if (x && x.pinned) { x.pinned = false; delete x.order; }
      moveSession(sid, sec.id);
    };
    g.appendChild(head);

    const body = el('div', 'group-body');
    if (!list.length) body.appendChild(el('div', 'group-empty', sec.isGroup ? '把对话拖到这里' : '还没有对话'));
    for (const s of list) body.appendChild(renderItem(s));
    g.appendChild(body);
    tree.appendChild(g);
  }
  if (searchText && typeof msgSearch !== 'undefined') { tree.appendChild(msgSearch.container()); msgSearch.paint(); }
  tree.scrollTop = keepScroll;
  if (typeof renderPendingChip === 'function') renderPendingChip();
}

// 侧栏里「刚完成还没看」的点：绿色完成、红色出错、橙色在等你处理
// 额度用完时对话里的提示（和 session-bridge.ts 的 QUOTA_TEXT 同一句）
const QUOTA_TEXT = 'Claude 的使用额度已用完，请稍后再试或联系管理员';
const UNREAD_TEXT = { done:'刚完成，还没看', error: '出错了，还没看', ask: '在等你处理' };

function renderItem(s) {
  const it = el('div', 'item' + (s.id === currentId ? ' active' : ''));
  it.dataset.testid = 'conversation-item';
  it.dataset.conversationId = s.id;
  it.dataset.sid = s.deepseaSid || ''; // 中转端的会话 sid（还没开会话时为空）
  it.draggable = true;
  it.title = s.title;
  const pend = typeof pendingOf === 'function' && pendingOf(s);
  if (pend) {
    // 在等你选择 / 批准：没看过就一直闪，看过后留标记，回答完消失
    it.classList.add('pending');
    if (pendingFresh(s)) { it.classList.add('blink'); it.style.cssText += ';' + animPhase(1600); }
    it.appendChild(el('span', 'unread-dot ask'));
  } else if (live[s.id]) { const d = el('span', 'running-dot'); d.style.cssText = animPhase(2400); it.appendChild(d); }
  else if (s.unread) {
    // 刚完成 / 出错 / 等你处理，还没点开看过
    const dot = el('span', 'unread-dot ' + s.unread);
    dot.title = UNREAD_TEXT[s.unread] || '';
    it.appendChild(dot);
    it.classList.add('unread', 'unread-' + s.unread);
  }
  const nm = el('span', 'iname', esc(s.title || '新对话'));
  nm.dataset.testid = 'conversation-title';
  nm.ondblclick = (e) => { e.stopPropagation(); inlineRename(s.id, nm); };
  it.appendChild(nm);
  // 刚完成 / 出错还没看：左边一道色条 + 右边一个小标签，不只是一个小点
  if (!pend && !live[s.id] && s.unread) it.appendChild(el('span', 'pend-tag done-tag ' + s.unread, s.unread === 'error' ? '出错' : s.unread === 'ask' ? '等你' : '完成'));
  if (pend) it.appendChild(el('span', 'pend-tag', pend.kind === 'plan' ? '待批准' : pend.kind === 'perm' ? '待允许' : '待选择'));
  const del = el('button', 'mini-btn del', icon('close'));
  del.title = '删除对话';
  del.dataset.testid = 'conversation-delete';
  del.onclick = (e) => { e.stopPropagation(); deleteSession(s.id); };
  it.appendChild(del);
  const more = el('button', 'mini-btn more', icon('more'));
  more.onclick = (e) => { e.stopPropagation(); sessionMenu(s.id, e); };
  it.appendChild(more);
  it.onclick = () => openSession(s.id);
  it.oncontextmenu = (e) => { e.preventDefault(); sessionMenu(s.id, e); };
  it.ondragstart = (e) => {
    e.dataTransfer.setData('text/session', s.id);
    e.dataTransfer.effectAllowed = 'move';
    it.classList.add('dragging');
  };
  it.ondragend = () => it.classList.remove('dragging');
  // 拖到另一个对话上：上半部分放到它前面，下半部分放到它后面（搜索时只显示一部分，不排序）
  const where = (e) => { const r = it.getBoundingClientRect(); return e.clientY > r.top + r.height / 2; };
  it.ondragover = (e) => {
    // 按时间分段的列表是自动排的，不能拖着排顺序
    if (searchText || (typeof newUi !== 'undefined' && newUi.timeList()) || ![...e.dataTransfer.types].includes('text/session')) return;
    e.preventDefault();
    e.stopPropagation();
    const after = where(e);
    it.classList.toggle('drop-after', after);
    it.classList.toggle('drop-before', !after);
  };
  it.ondragleave = () => it.classList.remove('drop-before', 'drop-after');
  it.ondrop = (e) => {
    const sid = e.dataTransfer.getData('text/session');
    it.classList.remove('drop-before', 'drop-after');
    if (!sid || searchText || (typeof newUi !== 'undefined' && newUi.timeList())) return;
    e.preventDefault();
    e.stopPropagation();
    reorderSession(sid, s.id, where(e));
  };
  return it;
}

function moveSession(sid, groupId) {
  const s = findSession(sid);
  if (!s) return;
  delete s.history;
  s.groupId = groupId;
  s.pinned = false; // 移到某个分组 = 不再置顶
  delete s.order; // 拖到分组标题上：放到那个分组的最上面
  if (groupId) findGroup(groupId).collapsed = false;
  save();
  renderSidebar();
  renderTitle();
}

// 放进 / 拿出「历史版本」（groupId 不动，拿出来就回到原来的分组）
function toHistory(sid, kind) {
  const s = findSession(sid);
  if (!s) return;
  s.history = { kind: kind || 'manual', at: Date.now() };
  s.pinned = false;
  delete s.order;
  save();
  renderSidebar();
}
function fromHistory(sid) {
  const s = findSession(sid);
  if (!s || !s.history) return;
  delete s.history;
  delete s.order;
  save();
  renderSidebar();
  const g = s.groupId && findGroup(s.groupId);
  toast(`已放回「${g ? g.name : groupsHere().length ? '未分组' : '对话'}」`);
}

// ---------- 右键菜单 ----------
function showMenu(items, e) {
  const m = $('#menu');
  m.innerHTML = '';
  // 同一个 #menu 给各处的菜单共用：testid 跟着这一次弹出的是哪个菜单走
  if (e.testid) m.dataset.testid = e.testid;
  else m.removeAttribute('data-testid');
  for (const it of items) {
    if (it === '-') { m.appendChild(el('div', 'sep')); continue; }
    if (it.label && !it.onClick) { m.appendChild(el('div', 'label', esc(it.label))); continue; }
    const b = el('button', (it.danger ? 'danger ' : '') + (it.current ? 'current' : ''), (it.icon ? icon(it.icon) : '') + `<span>${esc(it.text)}</span>` + (it.desc ? `<span class="desc">${esc(it.desc)}</span>` : ''));
    if (it.testid) b.dataset.testid = it.testid;
    b.onclick = () => { hideMenu(); it.onClick(); };
    m.appendChild(b);
  }
  // 放不下时在菜单里滚动：向上弹的不盖住按钮，其余不超出窗口
  m.style.maxHeight = Math.max(160, (e.above != null ? e.above - 14 : window.innerHeight - 16)) + 'px';
  m.classList.remove('hidden');
  m.scrollTop = 0;
  const r = m.getBoundingClientRect();
  const x = Math.min(e.clientX, window.innerWidth - r.width - 8);
  const y = e.above != null ? Math.max(8, e.above - r.height - 6) : Math.min(e.clientY, window.innerHeight - r.height - 8);
  m.style.left = x + 'px';
  m.style.top = y + 'px';
  // 从底部按钮往上弹的菜单：按钮的位置可能刚好在重新排版（切换对话后状态栏刷新），弹出那一刻量到的位置不准就会飘在半空；
  // 排版稳定之后再按按钮当时的位置量一次、摆正
  if (e.anchor) {
    const place = () => {
      if (m.classList.contains('hidden') || !e.anchor.isConnected) return;
      const a = e.anchor.getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      m.style.maxHeight = Math.max(160, a.top - 14) + 'px';
      m.style.left = Math.min(a.left, window.innerWidth - mr.width - 8) + 'px';
      m.style.top = Math.max(8, a.top - mr.height - 6) + 'px';
    };
    requestAnimationFrame(place);
    setTimeout(place, 150);
  }
}
function hideMenu() { $('#menu').classList.add('hidden'); }
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu')) hideMenu(); });
window.addEventListener('blur', hideMenu);

function sessionMenu(sid, e) {
  const s = findSession(sid);
  const items = [
    { text: s.pinned ? '取消置顶' : '置顶', icon: 'pin', onClick: () => togglePin(sid) },
    { text: '重命名', icon: 'pencil', onClick: () => {
      const n = [...document.querySelectorAll('#tree .item')].find((x) => x.dataset.conversationId === sid);
      if (n) inlineRename(sid, n.querySelector('.iname')); else renameSession(sid);
    } },
    '-',
  ];
  if (typeof newUi !== 'undefined' && newUi.on()) items.unshift(...newUi.markItems(s));
  // 分组收成一项，点开才是分组列表（分组多了全摊开菜单太长）
  const cg = s.groupId && findGroup(s.groupId);
  items.push({ text: '移动到分组…', icon: 'folder', desc: cg ? cg.name : '未分组', onClick: () => setTimeout(() => {
    const sub = [{ label: '移动到分组' }];
    // 手动建的日期分组（11月18日）不列出来：列表已经按时间分段了。正在用的那个除外
    const dateG = (g) => typeof newUi !== 'undefined' && newUi.timeList() && newUi.DATE_RE.test(g.name) && g.id !== s.groupId;
    for (const g of groupsHere()) if (!dateG(g)) sub.push({ text: g.name, icon: 'folder', current: s.groupId === g.id, onClick: () => moveSession(sid, g.id) });
    sub.push('-');
    if (s.groupId && !s.history) sub.push({ text: '移出分组', icon: 'back', onClick: () => moveSession(sid, null) });
    sub.push({ text: '新建分组并移入', icon: 'folderPlus', onClick: async () => {
      const g = await createGroup();
      if (g) moveSession(sid, g.id);
    } });
    showMenu(sub, e);
  }, 0) });
  items.push('-', s.history ? { text: '放回原来的分组', icon: 'back', onClick: () => fromHistory(sid) } : { text: '放进历史版本', icon: 'history', onClick: () => toHistory(sid) });
  if (s.started && s.claudeId && !live[sid]) items.push('-', { text: '从服务器重新载入', icon: 'refresh', onClick: () => reloadFromServer(sid) });
  items.push('-', { text: '删除对话', icon: 'close', danger: true, onClick: () => deleteSession(sid) });
  showMenu(items, e);
}

function groupMenu(gid, e) {
  showMenu([
    { text: '在此分组新建对话', icon: 'plus', onClick: () => startNewChat(gid) },
    { text: '重命名分组', icon: 'pencil', onClick: () => renameGroup(gid) },
    '-',
    { text: '删除分组', icon: 'close', danger: true, onClick: () => deleteGroup(gid) },
  ], e);
}

function inlineRename(sid, nameEl) {
  const s = findSession(sid);
  if (!s || !nameEl) return;
  const item = nameEl.closest('.item');
  item.draggable = false;
  const input = el('input', 'iname-edit');
  input.value = s.title || '';
  input.maxLength = 60;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    if (commit && v && v !== s.title) {
      s.title = v;
      s.titleLocked = true;
      save();
      renderTitle();
      syncTitle(s);
    }
    renderSidebar();
  };
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);
  input.onclick = (e) => e.stopPropagation();
  input.onmousedown = (e) => e.stopPropagation();
}

// 名称同步到服务器上的 Claude Code 会话（终端里 claude --resume 看到的也是这个名字）；还没开始的对话不用
// quiet：后台补写（不弹提示），记录文件还没建好就过几秒再试一次
function syncTitle(s, auto, quiet, retried) {
  if (!s || !s.started || !s.claudeId) return;
  const srv = s.serverId && (data.servers || []).find((x) => x.id === s.serverId);
  api.claudeRename({ claudeId: s.claudeId, title: s.title, auto: !!auto, server: srv ? pickServer(srv) : null }).then((r) => {
    if (r.ok) return;
    if (quiet) { if (!retried) setTimeout(() => syncTitle(s, auto, true, true), 6000); return; }
    if (!auto) toast(/还没有这个会话的记录/.test(r.message) ? '名称已改；这个对话还没在服务器上跑过，第一次运行后会自动同步过去' : '名称已改，但没能同步到服务器：' + r.message, 4000);
  });
}
// 分支 / 另存时名字里带的时间：10-18 11:44
const stampNow = () => { const d = new Date(), p = (n) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };

async function renameSession(sid) {
  const s = findSession(sid);
  const name = await promptModal('重命名对话', '对话名称', s.title);
  if (name == null) return;
  s.title = name.trim() || s.title;
  s.titleLocked = true;
  save();
  renderSidebar();
  renderTitle();
  syncTitle(s);
}

async function deleteSession(sid) {
  const s = findSession(sid);
  const running = !!live[sid];
  const ok = await confirmModal('删除对话', running ? `「${s.title}」还在回复。要先停止、再删除吗？删除后无法恢复（VM 上的会话记录保留，可以从历史对话里找回）。` : `确定删除「${s.title}」吗？删除后无法恢复（VM 上的会话记录保留，可以从历史对话里找回）。`, running ? '停止并删除' : '删除', 'conversation-delete-confirm');
  if (!ok) return;
  // 中转端还有这个对话的会话：关掉它（在回复的也随之停下）。VM 上的会话记录不删
  if (s.deepseaSid) api.closeRun({ sessionId: sid, sid: s.deepseaSid }).then((r) => { if (r && !r.ok) toast(`对话已删除，但没能关掉 VM 上的会话：${r.message}`, 5000); });
  if (running) {
    // 同时就强制收尾：连接死了、卡住的对话也一样能删
    forceEndRun(sid, { stopped: true });
    delete live[sid];
  }
  if (typeof dock !== 'undefined') dock.forget(sid);
  data.sessions = data.sessions.filter((x) => x.id !== sid);
  clearDraft(sid);
  if (currentId === sid) { currentId = null; draftKey = null; useDraftFor(null); }
  save();
  renderAll();
}

async function createGroup() {
  const name = await promptModal('新建分组', '分组名称', '');
  if (!name || !name.trim()) return null;
  const g = { id: uid(), name: name.trim(), collapsed: false, createdAt: Date.now(), serverId: data.currentServer || null };
  data.groups.push(g);
  save();
  renderSidebar();
  return g;
}

async function renameGroup(gid) {
  const g = findGroup(gid);
  const name = await promptModal('重命名分组', '分组名称', g.name);
  if (name == null || !name.trim()) return;
  g.name = name.trim();
  save();
  renderSidebar();
  renderTitle();
}

async function deleteGroup(gid) {
  const g = findGroup(gid);
  // 分组只属于一台服务器；看得见的是没置顶、不在历史版本里的，置顶的显示在「置顶」区，历史版本不受影响
  const all = data.sessions.filter((s) => s.groupId === gid);
  const here = all.filter((s) => !s.pinned && !s.history).length;
  const pinned = all.filter((s) => s.pinned && !s.history).length;
  const hist = all.filter((s) => s.history).length;
  const parts = [];
  if (here) parts.push(`${here} 个对话会移到「未分组」`);
  if (pinned) parts.push(`${pinned} 个置顶的留在「置顶」里`);
  if (hist) parts.push(`${hist} 个历史版本不受影响`);
  const ok = await confirmModal('删除分组', parts.length ? `删除分组「${g.name}」？${parts.join('，')}，对话都不会被删除。` : `删除分组「${g.name}」？里面没有对话。`, '删除');
  if (!ok) return;
  data.sessions.forEach((s) => { if (s.groupId === gid) s.groupId = null; });
  data.groups = data.groups.filter((x) => x.id !== gid);
  if (newChatGroup === gid) newChatGroup = null;
  save();
  renderAll();
}

// ---------- 对话区 ----------
function renderTitle() {
  if (typeof renderCwd === 'function') renderCwd();
  const t = $('#title');
  const s = findSession(currentId);
  if (s) {
    const g = s.groupId && findGroup(s.groupId);
    t.innerHTML = esc(s.title) + (g ? ` <span class="tg">· ${esc(g.name)}</span>` : '');
    t.title = '点击重命名';
  } else if (newChatGroup && findGroup(newChatGroup)) {
    t.innerHTML = `新对话 <span class="tg">· ${esc(findGroup(newChatGroup).name)}</span>`;
    t.title = '';
  } else {
    t.innerHTML = '';
  }
  renderSidChip(s);
}

// 标题旁边的会话 ID：点一下复制，想在终端里接着聊就 /resume 这个 ID
function renderSidChip(s) {
  const chip = $('#sid-chip');
  const id = s && s.started ? s.claudeId || s.id : '';
  chip.hidden = !id;
  if (!id) return;
  chip.innerHTML = `${icon('copy')}<span>${esc(id.slice(0, 8))}</span>`;
  chip.title = `会话 ID：${id}\n点击复制。想在终端里接着聊：先进入这个对话的工作文件夹（${s.cwd || '默认工作文件夹'}），再输入 /resume ${id}`;
  chip.onclick = () => { navigator.clipboard.writeText(id); toast('已复制会话 ID，终端里输入 /resume 再粘贴就能接着聊'); };
}

function greeting() {
  const h = new Date().getHours();
  const p = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 13 ? '中午好' : h < 18 ? '下午好' : '晚上好';
  return `${p}，有什么可以帮你？`;
}

// 很长的对话只画一段：打开时画最后 MSG_PAGE 条，滚到顶自动补更早的、滚到底补后面的；
// 时间轴跳到很早的地方时只画那附近一段。几千条的会话也不会一次塞进几千个节点卡死
const MSG_PAGE = 40;
const msgWin = { start: 0, end: 0 };

function renderMessages() {
  const s = findSession(currentId);
  const n = s ? s.messages.length : 0;
  renderMsgRange(Math.max(0, n - MSG_PAGE), n);
  scrollToBottom(true);
  unseenNew = false;
  if (typeof updateToBottom === 'function') updateToBottom();
}

function renderMsgRange(a, b) {
  const box = $('#messages');
  box.innerHTML = '';
  const s = findSession(currentId);
  $('#empty').classList.toggle('hidden', !!(s && s.messages.length));
  renderNewChatOpts();
  $('#greeting').textContent = greeting();
  msgWin.start = a;
  msgWin.end = b;
  if (!s) return;
  const top = el('div', 'msg-edge top');
  top.id = 'msg-top';
  top.onclick = () => extendMsgs(-1);
  box.appendChild(top);
  const frag = document.createDocumentFragment();
  for (let i = a; i < b; i++) frag.appendChild(renderMessage(s, s.messages[i], i));
  box.appendChild(frag);
  const bottom = el('div', 'msg-edge bottom');
  bottom.id = 'msg-bottom';
  bottom.onclick = () => { renderMessages(); if (typeof timeline !== 'undefined') timeline.sync(true); };
  box.appendChild(bottom);
  renderMsgEdges(s);
}

function renderMsgEdges(s) {
  const top = $('#msg-top');
  const bottom = $('#msg-bottom');
  if (!top || !s) return;
  top.classList.toggle('hidden', msgWin.start <= 0);
  top.textContent = `更早的 ${msgWin.start} 条消息 · 往上滚自动加载`;
  const after = s.messages.length - msgWin.end;
  bottom.classList.toggle('hidden', after <= 0);
  bottom.textContent = `后面还有 ${after} 条消息 · 点这里回到最新`;
}

// 往上（dir<0）或往下补一页；往上补时保持眼前看到的内容不动
function extendMsgs(dir) {
  const s = findSession(currentId);
  if (!s) return;
  const box = $('#messages');
  const frag = document.createDocumentFragment();
  if (dir < 0) {
    if (msgWin.start <= 0) return;
    const a = Math.max(0, msgWin.start - MSG_PAGE);
    for (let i = a; i < msgWin.start; i++) frag.appendChild(renderMessage(s, s.messages[i], i));
    const sc = $('#scroller');
    const h0 = sc.scrollHeight;
    const t0 = sc.scrollTop;
    $('#msg-top').after(frag);
    sc.scrollTop = t0 + (sc.scrollHeight - h0);
    msgWin.start = a;
  } else {
    const n = s.messages.length;
    if (msgWin.end >= n) return;
    const b = Math.min(n, msgWin.end + MSG_PAGE);
    for (let i = msgWin.end; i < b; i++) frag.appendChild(renderMessage(s, s.messages[i], i));
    box.insertBefore(frag, $('#msg-bottom'));
    msgWin.end = b;
  }
  renderMsgEdges(s);
}

// 确保第 i 条消息画出来了（时间轴、后台任务跳转用）：就在附近就补上，离得远就只画它附近一段
function ensureMsgRendered(i) {
  const s = findSession(currentId);
  if (!s || i < 0 || i >= s.messages.length) return null;
  if (i < msgWin.start || i >= msgWin.end) {
    if (i >= msgWin.start - MSG_PAGE && i < msgWin.start) extendMsgs(-1);
    else if (i < msgWin.end + MSG_PAGE && i >= msgWin.end) extendMsgs(1);
    else renderMsgRange(Math.max(0, i - 10), Math.min(s.messages.length, i + 30));
  }
  return $('#messages').querySelector(`:scope > .msg[data-index="${i}"]`);
}

// 「回到底部」按钮（照着 Claude 的做法）：往上翻、离底部超过半屏才出现在输入框正上方，回到底部附近就消失；
// Claude 正在回复而你在上面看时带个小点，提示下面有新内容；点一下平滑滚到底（时间轴跳到很早的地方时直接回到最新）
const toBottomBtn = el('button', 'to-bottom hidden', `${icon('down')}<i class="tb-dot"></i>`);
toBottomBtn.title = '回到最新';
$('#composer-wrap').appendChild(toBottomBtn);
let unseenNew = false;
function updateToBottom(newContent) {
  const sc = $('#scroller');
  const s = findSession(currentId);
  const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  const behind = !!(s && msgWin.end < s.messages.length);
  const away = !!s && (behind || gap > Math.max(240, sc.clientHeight * 0.5));
  if (gap < 120 && !behind) unseenNew = false;
  else if (newContent && (away || gap > 120)) unseenNew = true;
  toBottomBtn.classList.toggle('hidden', !away);
  toBottomBtn.classList.toggle('new', away && unseenNew);
  toBottomBtn.title = unseenNew ? '有新内容，回到最新' : '回到最新';
}
toBottomBtn.onclick = () => {
  const s = findSession(currentId);
  unseenNew = false;
  if (s && msgWin.end < s.messages.length) {
    renderMessages();
    if (typeof timeline !== 'undefined') timeline.sync(true);
  } else {
    const sc = $('#scroller');
    followBottom = true;
    sc.scrollTo({ top: sc.scrollHeight, behavior: 'smooth' });
  }
  $('#input').focus();
};

let msgScrollQueued = false;
$('#scroller').addEventListener('scroll', () => {
  if (msgScrollQueued) return;
  msgScrollQueued = true;
  requestAnimationFrame(() => {
    msgScrollQueued = false;
    const sc = $('#scroller');
    const s = findSession(currentId);
    if (!s) return;
    if (sc.scrollTop < 400 && msgWin.start > 0) extendMsgs(-1);
    else if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 400 && msgWin.end < s.messages.length) extendMsgs(1);
    updateToBottom();
  });
}, { passive: true });

// ---------- 回复中的状态行：呼吸的圆点 + 在干什么 + 用了多久，有内容时可以展开看 ----------
// 圆点：思考时一大一小地呼吸；在操作时平滑张开成转动的圆环。整行在流式重画时沿用同一个节点，动画不会被打断
const ORB_HTML = '<span class="orb"><span class="orb-dot"><i></i></span><span class="orb-ring"><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.5"/></svg></span></span>';
const LIVE_ST_KEY = {};
const unjson = (t) => String(t || '').replace(/\\n/g, '\n').replace(/\\t/g, '  ').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
function liveStatusInfo(s, last, idle) {
  const lv = live[s.id] || {};
  const lab = (name, input) => {
    const [, label, sum] = TOOL_LABELS[name] || mcpLabel(name) || ['', name, () => ''];
    let sub = '';
    try { sub = input ? String(sum(input) || '') : ''; } catch (_) {}
    return { label, sub };
  };
  if (last && last.type === 'tool' && last.status === 'running') {
    const { label, sub } = lab(last.name, last.input);
    const cmd = last.name === 'Bash' && last.input ? last.input.command : '';
    return { kind: 'act', key: 'tool:' + last.id, since: last.startedAt, label: `正在操作：${label}`, sub,
      body: cmd || sub, note: '命令运行过程中的输出 Claude 不往外传，结束后会显示在上面的卡片里' };
  }
  if (lv.draft) {
    const { label } = lab(lv.draft.name);
    const n = lv.draft.chars;
    return { kind: 'act', key: 'draft:' + lv.draft.name, label: `正在准备操作：${label}`, sub: lv.draft.hint,
      extra: n ? `已写 ${n >= 10000 ? (n / 10000).toFixed(1) + ' 万' : n} 字` : '', body: unjson(lv.draft.tail), note: '写完后会出现在上面的卡片里' };
  }
  if (lv.thinking || !idle) {
    // Claude 不是边想边传：每想完一段，才把这一段的摘要一次性给出来。所以正在想的这一段没有文字是正常的，
    // 这时把刚想完的上一段摘要留在这里（以前一收到就清掉了，等于永远看不到）
    const cur = lv.thinkText || '';
    const prev = lv.lastThought || '';
    const verb = spinVerb(lv);
    return { kind: 'breath', key: 'think', label: verb[1] + '…', tip: verb[0] + '…', turnTime: true, body: cur || prev,
      note: cur ? '' : prev ? '上面是刚想完的上一段，正在想的这一段还没有内容传出来' : '这一段思考的内容还没有传出来' };
  }
  // 这一轮还没结束、又没有新内容：多半在等后台的子助手或命令，说清楚在等谁
  const tasks = s.messages.flatMap((m) => m.tasks || []).filter((t) => t.status === 'running');
  if (tasks.length) {
    const t = tasks[0];
    const what = (t.desc || (t.kind === 'agent' ? '子助手' : '后台命令')).replace(/\s+/g, ' ');
    const prog = typeof taskProgressText === 'function' && t.progress ? taskProgressText(t.progress) : '';
    return { kind: 'act', key: 'wait:' + tasks.map((x) => x.id).join(), since: t.revived || t.start, label: tasks.length > 1 ? `在等后台的 ${tasks.length} 个任务` : `在等${t.kind === 'agent' ? '子助手' : '后台命令'}`, sub: what,
      body: tasks.map((x) => `${x.kind === 'agent' ? '子助手' : '命令'}：${(x.desc || '').slice(0, 120)}${x.progress && typeof taskProgressText === 'function' ? '\n  ' + taskProgressText(x.progress) : ''}`).join('\n'), note: prog ? '' : '点输入框下面的「后台任务」可以看实时输出、或者停掉它' };
  }
  return { kind: 'breath', key: 'idle', label: 'Claude 还在继续', body: '', note: '这一轮还没结束（还没收到 Claude 的结束信号），也没有在跑的后台任务；它可能在想下一步。等太久可以点右下角的停止' };
}
function liveStatus(s, last, idle, keep) {
  const lv = live[s.id] || {};
  const info = liveStatusInfo(s, last, idle);
  if (lv.lsKey !== info.key) { lv.lsKey = info.key; lv.lsAt = Date.now(); }
  const old = keep && keep.get(LIVE_ST_KEY);
  const node = old || el('div', 'live-st', `${ORB_HTML}<div class="ls-main"><button class="ls-h"><span class="ls-l"></span><span class="ls-s"></span><span class="ls-x"></span><span class="ls-t"></span><span class="ls-total"></span><span class="ls-k" title="这一轮到现在输出的 token：生成过程中是估算，每写完一段换成真实数"></span><span class="ls-g"></span><span class="ls-c">${icon('chevron')}</span></button><div class="ls-b"><pre></pre><div class="ls-n"></div></div></div>`);
  if (!old) {
    node._crBlock = LIVE_ST_KEY;
    node.querySelector('.ls-h').onclick = () => {
      if (!node.classList.contains('has-body')) return;
      const lv2 = live[s.id];
      if (lv2) lv2.lsOpen = !lv2.lsOpen;
      node.classList.toggle('open', !!(lv2 && lv2.lsOpen));
    };
  }
  node.dataset.kind = info.kind;
  node._since = info.since || lv.lsAt;
  node._sid = s.id;
  const lm = s.messages[s.messages.length - 1];
  node._turn = lm && lm.role === 'assistant' && lm.ts ? lm.ts : 0; // 这一轮从什么时候开始的（雾灰主题把「本轮已用」放在这一行，不占输入框下面的位置）
  if (info.turnTime && node._turn) node._since = node._turn; // 想的时候和终端一样显示整轮的用时
  node.querySelector('.ls-l').textContent = info.label;
  node.querySelector('.ls-l').title = info.tip || '';
  node.querySelector('.ls-s').textContent = info.sub ? info.sub.replace(/\s+/g, ' ').slice(0, 80) : '';
  node.querySelector('.ls-x').textContent = info.extra || '';
  const hasBody = !!(info.body || info.note);
  node.classList.toggle('has-body', hasBody);
  node.classList.toggle('open', hasBody && !!lv.lsOpen);
  const pre = node.querySelector('pre');
  const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  const body = info.body.length > 6000 ? '…' + info.body.slice(-6000) : info.body;
  if (pre.textContent !== body) { pre.textContent = body; if (atEnd) pre.scrollTop = pre.scrollHeight; }
  pre.hidden = !body;
  node.querySelector('.ls-n').textContent = info.note || '';
  updateLiveStatusTime(node);
  if (!old) return node;
  const ph = document.createComment('');
  ph._keep = old;
  return ph;
}
function updateLiveStatusTime(node) {
  const t = node._since ? Date.now() - node._since : 0;
  node.querySelector('.ls-t').textContent = t >= 1000 && typeof fmtDur === 'function' ? fmtDur(t) : '';
  // 这一步和整轮的时间差不多（刚开始）就不重复写两遍
  const all = node._turn ? Date.now() - node._turn : 0;
  updateLiveTok(node);
  const tot = node.querySelector('.ls-total');
  if (tot) tot.textContent = all >= 1000 && all - t > 3000 && typeof fmtDur === 'function' ? '本轮已用 ' + fmtDur(all) : '';
}
setInterval(() => { if (!winHidden) document.querySelectorAll('#messages .live-st').forEach(updateLiveStatusTime); }, 1000);
// 输出的 token 数：平滑地涨上去（步子和终端差不多），后面跟着思考了多久的提示
function updateLiveTok(node) {
  const lv = live[node._sid] || {};
  const goal = Math.round(lv.tok || 0);
  const d = goal - (lv.tokShown || 0);
  if (d < 0 || d > 5000) lv.tokShown = goal;
  else if (d) lv.tokShown = Math.min(goal, (lv.tokShown || 0) + (d < 18 ? 1 : d < 50 ? Math.max(2, Math.ceil(d * 0.15)) : Math.max(13, Math.ceil(d * 0.1))));
  const put = (sel, t) => { const e = node.querySelector(sel); if (e && e.textContent !== t) e.textContent = t; };
  put('.ls-k', lv.tokShown ? `↓ ${lv.tokShown.toLocaleString('en-US')} tokens` : '');
  put('.ls-g', thinkStage(lv));
}
setInterval(() => { if (!winHidden) document.querySelectorAll('#messages .live-st').forEach(updateLiveTok); }, 60);

// 用户消息里「> 」开头的段落是引用回复：显示成引用卡片，不露出原始的 > 符号；引用里的附件提示收成文件名
const ATTACH_NOTE_RE = /\n*\[我(?:上传了|附上了)[^\]\n]*路径如下，请直接读取\]\n((?:- [^\n]+\n?)+)\s*$/;
function quoteCard(lines) {
  let text = lines.join('\n').trim();
  let names = [];
  const m = ATTACH_NOTE_RE.exec(text);
  if (m) {
    names = m[1].split('\n').filter(Boolean).map((l) => l.slice(2).replace(/（文件夹，里面有 \d+ 个文件）$/, '').replace(/\/+$/, '').split(/[\\/]/).pop());
    text = text.slice(0, m.index).trim();
  }
  const card = el('div', 'q-card', `${icon('quote')}<div class="q-body">${text ? `<div class="q-text">${esc(text)}</div>` : ''}${names.length ? `<div class="q-files">${icon('file')}<span>${esc(names.join('、'))}</span></div>` : ''}</div>`);
  card._quote = text;
  const t = card.querySelector('.q-text');
  if (t) {
    card.title = '点击跳到被引用的原文';
    // 点卡片跳到原文；找不到原文（比如在更早没加载的消息里）就改成展开 / 收起
    card.onclick = (e) => {
      if (e.target.closest('.q-more')) return;
      if (!(typeof quoteLinks !== 'undefined' && quoteLinks.jumpToSource(card))) card.classList.toggle('open');
    };
    const more = el('button', 'q-more hidden', icon('chevDown'));
    more.title = '展开 / 收起';
    more.onclick = (e) => { e.stopPropagation(); card.classList.toggle('open'); };
    card.appendChild(more);
    requestAnimationFrame(() => { if (t.scrollHeight > t.clientHeight + 1) more.classList.remove('hidden'); else card.classList.add('short'); });
  }
  return card;
}
// 「引用回复」发出去的消息里，每段引用的第一行前面带一个看不见的标记（零宽空格），显示时才当成引用卡片；
// 自己手敲的「>」（比如 > 测试、<测试 换行 >）就是普通文字，原样显示。标记是这个版本加的，之前发的消息没有标记，按老办法认
const QUOTE_MARK = '\u200B';
const QUOTE_MARK_SINCE = Date.UTC(2026, 9, 25, 8, 0, 0);
function userBubble(text, ts) {
  const legacy = !!ts && ts < QUOTE_MARK_SINCE;
  const parts = [];
  for (const line of String(text).split('\n')) {
    const last = parts[parts.length - 1];
    let q = null;
    if (legacy) { const m = /^>\s?(.*)$/.exec(line); if (m) q = m[1]; }
    else if (line.startsWith(QUOTE_MARK + '>')) q = line.slice(2).replace(/^ /, '');
    else if (last && last.quote) { const m = /^> ?(.*)$/.exec(line); if (m) q = m[1]; }
    if (q !== null) { if (last && last.quote) last.lines.push(q); else parts.push({ quote: true, lines: [q] }); }
    else if (last && !last.quote) last.lines.push(line);
    else parts.push({ quote: false, lines: [line] });
  }
  if (!parts.some((x) => x.quote)) return el('div', 'bubble', esc(String(text).split(QUOTE_MARK).join('')));
  const b = el('div', 'bubble has-quote');
  for (const x of parts) {
    if (x.quote) { b.appendChild(quoteCard(x.lines)); continue; }
    const t = x.lines.join('\n').trim();
    if (t) b.appendChild(el('div', 'b-text', esc(t)));
  }
  return b;
}

// keep：流式重画时传进来的「段落 → 画面上已有的节点」，文字没变的段落直接沿用旧节点（见 liveRender）
// 思考摘要：只在内存里，不存盘（沿用 claude-remote 的做法）。msg → [{ at, text, open }]
const thoughtStore = new WeakMap();
function thoughtsOf(m) { return thoughtStore.get(m) || []; }
function addThought(m, text, start) {
  let list = thoughtStore.get(m);
  if (!list) { list = []; thoughtStore.set(m, list); }
  let t = list[list.length - 1];
  if (start || !t || t.at !== m.blocks.length) { t = { at: m.blocks.length, text: '', open: false }; list.push(t); }
  t.text = (t.text + text).slice(-50000);
}
function renderThought(t) {
  const box = el('div', 'think-block' + (t.open ? ' open' : ''));
  box.dataset.testid = 'thinking-block';
  const head = el('button', 'think-toggle', `${icon('spark')}<span>思考过程</span>`);
  head.dataset.testid = 'thinking-toggle';
  const body = el('div', 'think-body');
  body.dataset.testid = 'thinking-body';
  body.textContent = t.text;
  head.onclick = (e) => { e.stopPropagation(); t.open = !t.open; box.classList.toggle('open', t.open); };
  box.append(head, body);
  return box;
}

function renderMessage(s, m, index, keep) {
  if (m.role === 'user') {
    const w = el('div', 'msg user');
    w.dataset.index = index;
    w.dataset.testid = 'message-user';
    if (m.files && m.files.length) {
      const f = el('div', 'msg-files');
      for (const file of m.files) {
        // 图片带缩略图；点一下在右边预览（文件在服务器上）
        const c = el('span', 'chip' + (file.thumb ? ' has-thumb big' : '') + (file.remotePath ? ' link' : ''), `${file.thumb ? `<img class="chip-thumb" src="${file.thumb}" alt="" />` : icon(typeof iconFor === 'function' ? iconFor(file.name) : 'file')}<span class="cname">${esc(file.name)}</span>`);
        if (file.remotePath && typeof openFile === 'function') { c.title = '点击预览：' + file.remotePath; c.onclick = () => openFile(file.remotePath); }
        f.appendChild(c);
      }
      w.appendChild(f);
    }
    if (m.text) w.appendChild(userBubble(m.text, m.ts));
    if (m.merged) w.appendChild(el('div', 'merged-tag', '回复进行中插入：Claude 在这里读到了它'));
    w.appendChild(msgActions(s, m, index, !live[s.id]));
    return w;
  }
  const w = el('div', 'msg assistant');
  w.dataset.index = index;
  const thoughts = thoughtsOf(m);
  m.blocks.forEach((b, bi) => {
    for (const t of thoughts) if (t.at === bi) w.appendChild(renderThought(t));
    if (b.type === 'text') {
      const old = keep && keep.get(b);
      if (old && old._crText === b.text) {
        const ph = document.createComment('');
        ph._keep = old;
        w.appendChild(ph);
        return;
      }
      const node = renderMarkdown(b.text);
      node._crBlock = b;
      node._crText = b.text;
      node.dataset.testid = 'message-assistant';
      if (m.anchor) node.dataset.messageUuid = m.anchor;
      w.appendChild(node);
    }
    else if (b.type === 'tool') {
      w.appendChild(renderTool(b, (m.tasks || []).find((t) => t.toolId === b.id)));
      if (b.perm && typeof renderPerm === 'function') w.appendChild(renderPerm(b));
    }
  });
  for (const t of thoughts) if (t.at >= m.blocks.length) w.appendChild(renderThought(t));
  const isLast = index === s.messages.length - 1;
  // 后台任务可能是之前的回复启动的：整个对话一起算
  const running = s.messages.flatMap((x) => x.tasks || []).filter((t) => t.status === 'running');
  if (isLast && live[s.id] && live[s.id].replied && !live[s.id].thinking) {
    // 主回复已经结束，Claude 还在等后台任务，任务结束后会接着在这条回复里汇报
    const tip = running.length ? `回复完成，后台还有 ${running.length} 个任务在运行，结束后 Claude 会接着汇报` : '后台任务已结束，Claude 正在整理结果…';
    const row = el('div', 'thinking bg-wait', `${ORB_HTML}<span>${tip}</span>`);
    if (running.length) {
      const b = el('button', 'link-btn', '查看后台任务');
      b.onclick = () => openTasksPanel();
      row.appendChild(b);
    }
    w.appendChild(row);
  } else if (isLast && live[s.id]) {
    const last = m.blocks[m.blocks.length - 1];
    const asking = (last && last.name === 'AskUserQuestion' && last.ask && last.ask.state === 'pending') || m.blocks.some((b) => b.perm && b.perm.state === 'pending');
    // 最后一段是文字、又好几秒没有新内容：Claude 其实还在这一轮里（在想下一步、在等别的助手），给个提示，免得看着像结束了
    const idle = last && last.type === 'text' && live[s.id].lastAt && Date.now() - live[s.id].lastAt > 3000;
    if (live[s.id].status === 'compacting') w.appendChild(compactProgress(live[s.id]));
    else if (!asking && (!last || last.type !== 'text' || live[s.id].thinking || live[s.id].draft || idle || running.length)) w.appendChild(liveStatus(s, last, idle || running.length > 0, keep));
  }
  if (m.outputs && m.outputs.length) w.appendChild(renderOutputs(m.outputs));
  if (m.gap) { const g = el('div', 'note gap-notice', '有一段输出没收到'); g.dataset.testid = 'gap-notice'; w.appendChild(g); }
  // 额度用完：只给固定提示，不显示重置时间和用量（规格「不显示 Claude 账号信息和额度」；文字和 session-bridge.ts 的 QUOTA_TEXT 一致）
  if (m.quota) { const q = el('div', 'note quota-notice', esc(QUOTA_TEXT)); q.dataset.testid = 'quota-notice'; w.appendChild(q); }
  if (m.omitted) w.appendChild(el('div', 'note', m.omitted > 1 ? `有 ${m.omitted} 条消息太大没有显示` : '有一条消息太大没有显示'));
  if (m.stopped) { const n = el('div', 'note', '已停止'); n.dataset.testid = 'turn-stopped'; w.appendChild(n); }
  // 一轮结束后的花费（美元）
  if (m.doneAt && typeof m.cost === 'number') { const c = el('div', 'turn-cost', '$' + m.cost.toFixed(4)); c.dataset.testid = 'turn-cost'; c.title = '这一轮的花费'; w.appendChild(c); }
  if (m.error) {
    w.appendChild(el('div', 'err-box', `${icon('alert')}<span>${esc(m.error)}</span>`));
  }
  if (!(isLast && live[s.id])) w.appendChild(msgActions(s, m, index));
  if (isLast && m.recap && !live[s.id]) w.appendChild(el('div', 'msg-recap', `<b>回顾</b>${esc(m.recap)}`));
  return w;
}

function renderQueue() {
  const box = $('#messages');
  box.querySelectorAll('.msg.queued').forEach((n) => n.remove());
  const s = findSession(currentId);
  if (!s) return;
  for (const q of s.merged || []) {
    const w = el('div', 'msg user queued sent');
    if (q.files && q.files.length) {
      const f = el('div', 'msg-files');
      q.files.forEach((file) => f.appendChild(el('span', 'chip', `${icon('file')}<span class="cname">${esc(file.name)}</span>`)));
      w.appendChild(f);
    }
    if (q.text) w.appendChild(userBubble(q.text));
    w.appendChild(el('div', 'msg-acts queued-acts', `<span class="q-tag">${icon('history')}已送到 Claude，它下一步读到时会显示在读到的位置</span>`));
    box.insertBefore(w, $('#msg-bottom'));
  }
  if (!s.queue || !s.queue.length) return;
  for (const q of s.queue) {
    const w = el('div', 'msg user queued');
    if (q.files && q.files.length) {
      const f = el('div', 'msg-files');
      q.files.forEach((file) => f.appendChild(el('span', 'chip', `${icon('file')}<span class="cname">${esc(file.name)}</span>`)));
      w.appendChild(f);
    }
    if (q.text) w.appendChild(userBubble(q.text));
    const bar = el('div', 'msg-acts queued-acts', `<span class="q-tag">${icon('history')}排队中</span>`);
    const back = el('button', 'act', `${icon('back')}<span>撤回</span>`);
    back.title = '撤回这条还没发出的消息，内容放回输入框';
    back.onclick = () => {
      s.queue = s.queue.filter((x) => x !== q);
      const input = $('#input');
      if (!input.value.trim()) {
        input.value = q.text || '';
        pending = (q.files || []).map((f) => ({ uploadId: uid(), ...f }));
        renderAttachments();
        autoGrow();
      }
      save();
      renderQueue();
      toast('已撤回，Claude 手上的这一轮不受影响');
    };
    bar.appendChild(back);
    w.appendChild(bar);
    box.insertBefore(w, $('#msg-bottom'));
  }
}

function msgText(m) {
  if (m.role === 'user') return m.text || '';
  return m.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
}

// 消息时间：今天只显示时分，昨天、今年、更早依次带上日期
function fmtMsgTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

// 一轮进行中用户消息只画时间、不画按钮；一轮结束时只重画最后一条回复，这里把画面上用户消息的按钮补上
//（不然要等切换对话、整片重画后才能复制、编辑、回退）
function refreshUserActs(s) {
  document.querySelectorAll('#messages .msg.user').forEach((w) => {
    const i = Number(w.dataset.index);
    const old = w.querySelector(':scope > .msg-acts');
    if (old && s.messages[i]) old.replaceWith(msgActions(s, s.messages[i], i));
  });
}

// 消息下面一行：时间（回复还带用时）一直显示；按钮鼠标移上去才出现。buttons=false 时只有时间
function msgActions(s, m, index, buttons = true) {
  const bar = el('div', 'msg-acts');
  const meta = [];
  const done = doneNote(m);
  if (done) meta.push(`<span title="${esc([new Date(m.doneAt).toLocaleString('zh-CN'), done.tip].filter(Boolean).join('\n'))}">${esc(done.text)}</span>`);
  else if (m.ts) meta.push(`<span title="${esc(new Date(m.ts).toLocaleString('zh-CN'))}">${esc(fmtMsgTime(m.ts))}</span>`);
  if (meta.length) bar.appendChild(el('span', 'msg-meta', meta.join('<i>·</i>')));
  if (!buttons) return bar;
  const add = (ico, label, fn, disabled, tip) => {
    const b = el('button', 'act', `${icon(ico)}<span>${esc(label)}</span>`);
    b.title = tip || label;
    if (disabled) b.disabled = true;
    else b.onclick = fn;
    bar.appendChild(b);
    return b;
  };
  add('copy', '复制', () => { navigator.clipboard.writeText(msgText(m)); toast('已复制'); });
  if (m.role === 'user') {
    const prev = s.messages[index - 1];
    const ok = index === 0 || (prev && prev.anchor);
    add('pencil', '编辑', () => startEdit(s.id, index), !ok, ok ? '修改这条消息并重新发送，原对话会另存一份' : '这是旧版本产生的消息，不支持编辑');
    add('back', '回退到这里', () => rewindTo(s.id, index), !ok, ok ? '撤回这条消息及之后的对话，可以改了再发；原对话会另存一份' : '这是旧版本产生的消息，不支持回退');
  } else if (m.anchor) {
    // 不再先确认（规格「分叉」：选了就新建对话）。点错了也只是多一个放在「历史版本」里的分支，原对话不受影响
    const fb = add('branch', '从这里分叉', () => branchFrom(s.id, index), false, '从这条回复分出一个新对话，原对话不受影响');
    fb.dataset.testid = 'message-fork';
    fb.dataset.messageUuid = m.anchor;
  }
  return bar;
}

const clone = (x) => JSON.parse(JSON.stringify(x));

// opts.text：编辑后直接重新发送的内容；不传则把原文放回输入框
async function rewindTo(sid, index, opts = {}) {
  const s = findSession(sid);
  if (!s || live[sid]) return;
  const target = s.messages[index];
  if (opts.text == null) {
    const ok = await confirmModal('回退到这里', '这条消息和它之后的对话会被撤回，消息内容会放回输入框，可以修改后重新发送。原来的完整对话会另存为一个新对话，不会丢失。', '回退');
    if (!ok) return;
  }
  // 等确认的时候开始了新的一轮（claude 自己开的、别的使用端发的）：不回退，免得关会话打断它（第 2 轮 F5）
  if (live[sid]) return toast(`这一轮还在进行，等它结束或先停止再${opts.text == null ? '回退' : '编辑'}`, 5000);
  // 回退后要从分叉点重新开会话（p1c 审查意见 R1）：先关掉原来的会话、让主进程忘掉这个对话的绑定，
  // 否则下一条消息仍发进原会话（claude 看到的还是完整的旧上下文）。主进程不管关没关成都先忘掉绑定，
  // 所以没连上、关不掉时照样回退，旧会话留在 VM 上等空闲回收（第 2 轮 F5）
  if (s.deepseaSid) {
    const r = await api.closeRun({ sessionId: s.id, sid: s.deepseaSid });
    if (!r || !r.ok) console.warn('回退时没能关掉原来的会话：', (r && r.message) || '');
  }
  const suffix = `（${opts.text == null ? '回退前' : '编辑前'} ${stampNow()}）`;
  // 原来的完整对话另存一份，放进「历史版本」，不在分组里越积越多
  const backup = { ...clone(s), id: uid(), title: `${s.title}${suffix}`, claudeId: s.claudeId || s.id, pendingFork: s.pendingFork || null, updatedAt: Date.now() - 1, pinned: false, history: { kind: opts.text == null ? 'rewind' : 'edit', at: Date.now() } };
  delete backup.order;
  // 备份不和原对话共用会话：以后继续它时按 claude 的对话 ID 接上
  delete backup.deepseaSid;
  delete backup.lastSeq;
  data.sessions.push(backup);
  const prev = s.messages[index - 1];
  s.messages = s.messages.slice(0, index);
  s.usage = null;
  s.deepseaSid = null;
  s.lastSeq = 0;
  if (prev && prev.anchor) {
    s.pendingFork = { from: prev.anchorSid || s.claudeId || s.id, at: prev.anchor };
  } else {
    s.pendingFork = null;
    s.claudeId = uid();
    s.started = false;
  }
  s.updatedAt = Date.now();
  // 原消息的附件还在服务器上，直接放回输入框
  pending = (target.files || []).filter((f) => f.remotePath).map((f) => ({ uploadId: uid(), name: f.name, remotePath: f.remotePath, size: f.size, status: 'done' }));
  renderAttachments();
  $('#input').value = opts.text != null ? opts.text : target.text || '';
  autoGrow();
  save();
  renderAll();
  if (opts.text != null) {
    toast(`已按修改后的内容重新发送，原对话另存在侧栏最下面的「历史版本」里`, 4000);
    return sendMessage();
  }
  $('#input').focus();
  toast('已回退，原对话另存在侧栏最下面的「历史版本」里', 4000);
}

function startEdit(sid, index) {
  const s = findSession(sid);
  const m = s && s.messages[index];
  const node = document.querySelector(`#messages .msg.user[data-index="${index}"]`);
  if (!m || !node || live[sid]) return;
  const bubble = node.querySelector('.bubble') || node.appendChild(el('div', 'bubble'));
  const acts = node.querySelector('.msg-acts');
  if (acts) acts.remove();
  const box = el('div', 'edit-box');
  const ta = el('textarea', 'edit-input');
  ta.value = m.text || '';
  const bar = el('div', 'edit-bar', '<span class="help">保存后会从这条消息重新生成回复，原对话另存一份</span>');
  const cancel = el('button', 'btn', '取消');
  const ok = el('button', 'btn primary', '保存并重新发送');
  bar.append(cancel, ok);
  box.append(ta, bar);
  bubble.replaceWith(box);
  const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 320) + 'px'; };
  ta.oninput = grow;
  grow();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
  cancel.onclick = () => renderMessages();
  ok.onclick = () => {
    const text = ta.value.trim();
    if (!text) return toast('内容不能为空');
    rewindTo(sid, index, { text });
  };
  ta.onkeydown = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); renderMessages(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ok.click(); }
  };
}

function branchFrom(sid, index) {
  const s = findSession(sid);
  const m = s && s.messages[index];
  if (!m || !m.anchor) return;
  const b = {
    serverId: s.serverId || data.currentServer || null,
    id: uid(),
    title: `${s.title.replace(/ · 分支 \d\d-\d\d \d\d:\d\d$/, '').slice(0, 40)} · 分支 ${stampNow()}`,
    groupId: s.groupId || null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    started: true,
    claudeId: null,
    pendingFork: { from: m.anchorSid || s.claudeId || s.id, at: m.anchor },
    caps: s.caps ? clone(s.caps) : null,
    // 分支接着原对话的模型、强度，在原对话的文件夹里跑（以前都没带：模型会变成「新对话默认」，文件夹不一样时还续不上）
    cwd: s.cwd || null,
    // 额外说明也沿用原对话开对话时记下的那一份（原对话没记就记下现在设置里的）
    appendPrompt: typeof s.appendPrompt === 'string' ? s.appendPrompt : String(data.settings.appendPrompt || ''),
    model: knownModel(s.model) ? s.model : lastUsedModel(s) || '',
    effort: s.effort || '',
    messages: clone(s.messages.slice(0, index + 1)),
    // 先放在「历史版本」里：在分支里发了消息才算要接着用，自动回到原来的分组；没用过的就一直待在历史版本里
    history: { kind: 'branch', at: Date.now() },
  };
  b.claudeId = b.id;
  data.sessions.push(b);
  save();
  openSession(b.id);
  toast('已从这里分出新对话，原对话不受影响。在分支里发了消息，它就会回到原来的分组', 5000);
}

const TOOL_LABELS = {
  Bash: ['terminal', '运行命令', (i) => i.description || i.command],
  Read: ['file', '读取文件', (i) => i.file_path],
  Write: ['file', '创建文件', (i) => i.file_path],
  Edit: ['pencil', '修改文件', (i) => i.file_path],
  MultiEdit: ['pencil', '修改文件', (i) => i.file_path],
  NotebookEdit: ['pencil', '修改笔记本', (i) => i.notebook_path],
  Glob: ['search', '查找文件', (i) => i.pattern],
  Grep: ['search', '搜索内容', (i) => i.pattern],
  LS: ['folder', '查看目录', (i) => i.path],
  WebSearch: ['globe', '搜索网页', (i) => i.query],
  WebFetch: ['globe', '打开网页', (i) => i.url],
  TodoWrite: ['list', '更新计划', () => ''],
  Task: ['spark', '派出助手', (i) => i.description],
  Agent: ['spark', '派出助手', (i) => i.description],
  AskUserQuestion: ['list', '向你提问', (i) => (i.questions && i.questions[0] && i.questions[0].question) || ''],
  ExitPlanMode: ['list', '计划', () => ''],
};

// task：这次调用对应的后台任务（后台运行的命令、派出的助手），没有则为空
// 工具结果里的授权 / 登录链接（飞书授权、OAuth、设备码登录等）：Claude 往往紧接着就在等你授权，
// 链接藏在折叠的卡片里就像卡住了，所以单独拿出来放在卡片下面
// 只认真的要你去浏览器点一下的链接，别把命令输出里路过的网址都当成授权（曾把本地调试服务的 /login 接口当成要授权）：
// 1) 链接本身带 OAuth / 设备码的明显特征才算；只带 login、auth、verify 这类弱特征时，输出里还得有「请打开 / 浏览器 / 授权 / open this url」之类的话
// 2) 本机 / 内网 / 自己项目的域名不算：Claude 跑在服务器上，你的浏览器打不开它的 localhost；自己调试服务的登录接口更不是在等你
const AUTH_STRONG_RE = /oauth|\/authorize\b|response_type=|client_id=|\/authen\b|device[_-]?code|user[_-]?code|verification[_-]?uri|\/login\/device/i;
const AUTH_WEAK_RE = /authen|authoriz|\/auth\b|\/login\b|signin|sign-in|verification|verify/i;
const AUTH_HINT_RE = /open (this |the |that )?(url|link|page)|visit|navigate to|go to|in (your |a |the )?browser|打开|浏览器|授权|扫码|登录以|complete (the )?(sign.?in|authoriz|login)|verification code|user code|device code|enter (the |this )?code/i;
// 3) 而且只认这几家会真的让你去浏览器授权的服务：飞书，以及 GitHub / Google / 微软的登录页。别的域名一律不弹。
//    Claude（claude.ai、claude.com、anthropic.com）不算：子账号不在使用端登录 Claude，由管理员在后台登录（p1c design.md 决策 12）
const AUTH_HOST_RE = /(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com|github\.com|accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com)$/i;
function authLinks(text) {
  const str = String(text || '');
  const urls = str.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
  const hinted = AUTH_HINT_RE.test(str);
  return [...new Set(urls.map((u) => u.replace(/[),.;]+$/, '')))].filter((u) => {
    let host = '';
    try { host = new URL(u).hostname; } catch (_) { return false; }
    if (!AUTH_HOST_RE.test(host)) return false;
    return AUTH_STRONG_RE.test(u) || (hinted && AUTH_WEAK_RE.test(u));
  }).slice(0, 2);
}

function renderAuthCard(url) {
  let host = url;
  try { host = new URL(url).host; } catch (_) {}
  const box = el('div', 'auth-card', `${icon('globe')}<div class="ac-main"><b>需要你在浏览器里完成授权</b><span>${esc(host)} · 授权后 Claude 会自动继续</span></div>`);
  box.dataset.testid = 'auth-link-card';
  const open = el('button', 'btn primary', '在浏览器中打开');
  open.onclick = () => api.openExternal(url);
  const copy = el('button', 'btn', '复制链接');
  copy.onclick = () => { navigator.clipboard.writeText(url); toast('链接已复制'); };
  box.append(open, copy);
  return box;
}

// MCP 工具名 mcp__服务器__工具 → 「MCP · 服务器」+ 工具名
function mcpLabel(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? ['plug', `MCP · ${m[1]}`, () => m[2].replace(/_/g, ' ')] : null;
}

function renderTool(b, task) {
  if (b.name === 'AskUserQuestion' && typeof renderAsk === 'function') return renderAsk(b);
  if (b.name === 'ExitPlanMode' && typeof renderPlan === 'function') return renderPlan(b);
  if (b.status !== 'running' && b.preview && !b.sub) {
    const links = authLinks(b.preview);
    if (links.length) {
      const wrap = el('div', 'tool-wrap');
      const inner = renderToolCard(b, task);
      wrap.appendChild(inner);
      links.forEach((u) => wrap.appendChild(renderAuthCard(u)));
      return wrap;
    }
  }
  return renderToolCard(b, task);
}

function agentModel(b) {
  if (b.model) return prettyModel(b.model);
  const m = b.input && b.input.model;
  if (m) return /^claude-/.test(m) ? prettyModel(m) : m.charAt(0).toUpperCase() + m.slice(1);
  return '同主对话模型';
}

function renderToolCard(b, task) {
  const [ico, label, sum] = TOOL_LABELS[b.name] || mcpLabel(b.name) || ['spark', b.name, (i) => JSON.stringify(i)];
  let summary = '';
  try { summary = sum(b.input || {}) || ''; } catch (_) {}
  // 有后台任务时以任务的状态为准（工具本身启动后马上就返回了）
  const status = task ? (task.status === 'running' ? 'running' : task.status === 'done' ? 'ok' : 'err') : b.status;
  const isAgent = b.name === 'Agent' || b.name === 'Task';
  const w = el('div', 'tool' + (status === 'ok' ? ' ok' : status === 'err' ? ' err' : '') + (isAgent ? ' agent' : ''));
  w.dataset.testid = 'tool-call';
  w.dataset.tool = b.name || '';
  const head = el('div', 'tool-head');
  const state = status === 'running' ? '<span class="spin"></span>' : status === 'err' ? icon('alert') : icon('check');
  const steps = (b.sub || []).filter((x) => x.type === 'tool');
  let extra = '';
  if (isAgent && status === 'running' && (task && task.progress)) extra = ' · ' + taskProgressText(task.progress);
  else if (isAgent && steps.length) extra = ` · ${steps.length} 步`;
  const tag = task ? `<span class="ttag">${task.status === 'running' ? '后台运行中' : TASK_STATUS[task.status] || '后台'}</span>` : '';
  // 子代理用的模型：交回结果后是实际型号，之前是派出时指定的（没指定就和主对话一样）
  const mtag = isAgent ? `<span class="ttag model" title="${esc(b.model ? '实际使用：' + b.model : b.input && b.input.model ? '派出时指定：' + b.input.model : '没有指定，和主对话用同一个模型')}">${esc(agentModel(b))}</span>` : '';
  // 改文件的卡片：标题上标出加了几行、删了几行，正文直接画出改前改后（和终端一样）
  const ch = typeof changesOf === 'function' && !isAgent ? changesOf(b.name, b.input) : null;
  const chg = ch ? `<span class="tchg">${ch.adds ? `<b class="a">+${ch.adds}</b>` : ''}${ch.dels ? `<b class="d">−${ch.dels}</b>` : ''}</span>` : '';
  head.innerHTML = `${icon(ico)}<span class="tlabel">${esc(label)}</span>${mtag}${tag}<span class="tsum">${esc(String(summary).split('\n')[0] + extra)}</span>${chg}`;
  // 读、写、改文件的卡片：右上角「预览」直接在右边打开那个文件
  const fp = b.input && b.input.file_path;
  if (fp && /^(Read|Write|Edit|MultiEdit)$/.test(b.name) && typeof openFile === 'function') {
    const pv = el('button', 'tprev', `${icon('eye')}<span>预览</span>`);
    pv.title = '在右边预览这个文件';
    pv.onclick = (e) => { e.stopPropagation(); openFile(fp); };
    head.appendChild(pv);
  }
  head.appendChild(el('span', 'tstate', state));
  w.appendChild(head);
  if (isAgent) {
    // 子助手：逐步列出它做了什么，最后是它交回的结果
    const body = el('div', 'tool-sub');
    if (b.input && b.input.prompt) {
      const p = el('div', 'sub-prompt');
      p.textContent = b.input.prompt.length > 600 ? b.input.prompt.slice(0, 600) + '…' : b.input.prompt;
      body.appendChild(p);
    }
    for (const x of b.sub || []) {
      if (x.type === 'tool') body.appendChild(renderTool(x));
      else if (x.type === 'text') { const t = el('div', 'sub-text'); t.textContent = x.text; body.appendChild(t); }
    }
    if (task && task.summary && !(b.sub || []).some((x) => x.type === 'text' && x.text.trim() === task.summary.trim())) {
      const t = el('div', 'sub-text'); t.textContent = task.summary; body.appendChild(t);
    }
    if (!body.childNodes.length) body.appendChild(el('div', 'sub-none', status === 'running' ? '助手已出发，步骤会显示在这里…' : '没有记录到助手的步骤'));
    w.appendChild(body);
  } else {
    const body = el('div', 'tool-body' + (ch ? ' has-diff' : ''));
    if (ch) {
      body.appendChild(renderDiff(ch));
      // 结果（成功一般只是一句「已更新」，出错时是原因）放在差异下面
      if (b.preview && !/^(The file .* has been (updated|created) successfully|File (created|updated) successfully)/i.test(b.preview.trim())) { const r = el('div', 'tres'); r.textContent = b.preview; body.appendChild(r); }
      w.classList.add('open'); // 改动默认展开，和终端一致
    } else {
      // 命令和结果分开放：命令原文（Bash）在上，结果在下
      if (b.name === 'Bash' && b.input) { const c = el('div', 'tin'); c.dataset.testid = 'tool-input'; c.textContent = '$ ' + b.input.command; body.appendChild(c); }
      if (task && task.status === 'running') body.appendChild(el('div', 'tnote', '在后台运行，可以在「后台任务」里查看实时输出或停止'));
      const r = el('div', 'tout');
      r.dataset.testid = 'tool-result';
      r.textContent = b.preview || (b.status === 'running' ? '执行中…' : '');
      body.appendChild(r);
      // Bash 默认展开（和终端一样看得到命令和输出），点标题收起，记在这一块上
      if (b.name === 'Bash' && b.open !== false) w.classList.add('open');
    }
    w.appendChild(body);
  }
  head.onclick = (e) => { e.stopPropagation(); w.classList.toggle('open'); if (b.name === 'Bash') b.open = w.classList.contains('open'); };
  return w;
}

// 压缩上下文：Claude 不报进度，只能按上下文大小估个时间（越大越久），显示已用时间 + 预估进度条
function compactEta(lv) {
  const ctx = lv.compactCtx || 0;
  return Math.min(180, Math.max(30, 20 + ctx / 4000));
}
function compactProgress(lv) {
  const box = el('div', 'compact-prog');
  box.innerHTML = '<div class="cp-h"><span class="spin"></span><b>正在压缩上下文</b><span class="cp-t"></span></div><div class="cp-bar"><i></i></div><div class="cp-n">Claude 正在把之前的对话总结成摘要，完成后会自动接着干活。进度条是按上下文大小估的，Claude 不汇报真实进度。</div>';
  updateCompactProgress(box, lv);
  return box;
}
function updateCompactProgress(box, lv) {
  const t = (Date.now() - (lv.compactAt || Date.now())) / 1000;
  const eta = compactEta(lv);
  // 前面匀速，接近预估时间后越走越慢，永远不到头（真完成了这块会直接消失）
  const p = t < eta * 0.8 ? t / eta : 0.8 + 0.17 * (1 - Math.exp(-(t - eta * 0.8) / eta));
  const sec = (x) => (x < 60 ? `${Math.round(x)} 秒` : `${Math.floor(x / 60)} 分 ${Math.round(x % 60)} 秒`);
  box.querySelector('.cp-bar i').style.width = (p * 100).toFixed(1) + '%';
  box.querySelector('.cp-t').textContent = t > eta ? `已用 ${sec(t)} · 比预估久一些，还在进行` : `已用 ${sec(t)} · 预计约 ${sec(eta)}`;
}

// 正在回复的对话好几秒没新内容：重画一次，显示「Claude 还在继续…」
setInterval(() => {
  const lv = live[currentId];
  if (lv && lv.status === 'compacting') document.querySelectorAll('.compact-prog').forEach((b) => updateCompactProgress(b, lv));
  if (lv && !lv.replied && lv.lastAt && !lv.idleShown && Date.now() - lv.lastAt > 3000) { lv.idleShown = true; scheduleLiveRender(); }
}, 1000);

let renderQueued = false;
// 流式回复：最多每 80 毫秒重画一次（每个字都重画，长回复时很吃 CPU）；窗口最小化时先不画，回来再补
let lastLiveRender = 0;
let winHidden = false;
let hiddenDirty = false;
api.onVisible((v) => {
  winHidden = !v;
  document.body.classList.toggle('win-hidden', winHidden);
  if (!winHidden && hiddenDirty) { hiddenDirty = false; scheduleLiveRender(); }
});
function scheduleLiveRender() {
  if (winHidden) { hiddenDirty = true; return; }
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => requestAnimationFrame(liveRender), Math.max(0, lastLiveRender + 80 - Date.now()));
}
function liveRender() {
  renderQueued = false;
  lastLiveRender = Date.now();
  const s = findSession(currentId);
  if (!s) return;
  const box = $('#messages');
  const idx = s.messages.length - 1;
  if (idx < 0) return;
  // 正在看前面的某一段（时间轴跳过去的）：最新那条不在画面里，只更新「后面还有几条」
  if (idx > msgWin.end) return renderMsgEdges(s);
  if (idx === msgWin.end) msgWin.end++;
  const nearBottom = followBottom;
  const old = box.querySelector(`.msg.assistant[data-index="${idx}"]`);
  // 已经写完的段落（文字没变）沿用画面上的旧节点、原地不动：不用重新排版，正在选中的文字、拖过的表格列宽也不会被冲掉
  const keep = new Map();
  if (old) for (const c of old.children) if (c._crBlock) keep.set(c._crBlock, c);
  const node = renderMessage(s, s.messages[idx], idx, keep);
  if (old) {
    // 保留已展开的工具详情
    const opened = [...old.querySelectorAll('.tool')].map((t) => t.classList.contains('open'));
    node.querySelectorAll('.tool').forEach((t, i) => opened[i] && t.classList.add('open'));
    // 把旧消息改成新内容：沿用的节点留在原处，其余的删掉 / 插进来，顺序和新画的一致
    const want = [...node.childNodes].map((c) => c._keep || c);
    const wantSet = new Set(want);
    for (const c of [...old.childNodes]) if (!wantSet.has(c)) c.remove();
    want.forEach((c, i) => { if (old.childNodes[i] !== c) old.insertBefore(c, old.childNodes[i] || null); });
    old.className = node.className;
  } else box.insertBefore(node, box.querySelector(':scope > .msg.queued') || $('#msg-bottom'));
  if (nearBottom) scrollToBottom();
  updateToBottom(!nearBottom);
}

function isNearBottom() {
  const sc = $('#scroller');
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120;
}
// 跟不跟着最新内容往下滚：你一往上翻（滚轮、拖滚动条、键盘）就不跟了，不和你抢；你自己滚回到底（或点「回到底部」）才接着跟
let followBottom = true;
let autoScrolling = false;
let lastScrollTop = 0;
function scrollToBottom() {
  const sc = $('#scroller');
  autoScrolling = true;
  sc.scrollTop = sc.scrollHeight;
  lastScrollTop = sc.scrollTop;
  followBottom = true;
  requestAnimationFrame(() => { autoScrolling = false; });
}
(() => {
  const sc = $('#scroller');
  sc.addEventListener('wheel', (e) => { if (e.deltaY < 0) followBottom = false; }, { passive: true });
  sc.addEventListener('keydown', (e) => { if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) followBottom = false; });
  sc.addEventListener('scroll', () => {
    const st = sc.scrollTop;
    if (!autoScrolling) {
      if (st < lastScrollTop - 2) followBottom = false; // 拖滚动条往上
      if (sc.scrollHeight - st - sc.clientHeight < 24) followBottom = true; // 自己回到了底
    }
    lastScrollTop = st;
  }, { passive: true });
})();

// ---------- 每个对话自己的输入草稿 ----------
// 输入框里还没发的文字和附件跟着对话走：切走时存下，切回来恢复（新对话用 '__new'）。
// 附件对象原样保存（还在上传的也会接着传完）；文字和传好的附件写进 data.ui.drafts，重启后也在
let draftKey = null;
const draftObjs = {};
const draftSegs = {};
function useDraftFor(nextId) {
  const next = nextId || '__new';
  const cur = draftKey || '__new';
  if (next === cur && draftKey !== null) return;
  data.ui.drafts = data.ui.drafts || {};
  const text = $('#input').value;
  if (draftKey !== null) {
    draftObjs[cur] = pending;
    const done = pending.filter((p) => p.status === 'done');
    draftSegs[cur] = composerSegs;
    if (text.trim() || done.length || composerSegs.length) data.ui.drafts[cur] = { text, segs: composerSegs.map((x) => ({ ...x })), files: done.map((p) => ({ name: p.name, remotePath: p.remotePath, promptPath: p.promptPath, size: p.size, thumb: p.thumb })) };
    else delete data.ui.drafts[cur];
  }
  const d = data.ui.drafts[next];
  pending = draftObjs[next] || (d && d.files ? d.files.map((f) => ({ ...f, uploadId: uid(), status: 'done' })) : []);
  $('#input').value = d ? d.text || '' : '';
  composerSegs = draftSegs[next] || (d && d.segs ? d.segs.map((x) => ({ ...x })) : d && d.quotes ? d.quotes.map((t) => ({ k: 'q', text: t })) : []);
  renderSegs();
  draftKey = next;
  if (typeof autoGrow === 'function') autoGrow();
  renderAttachments();
  save();
}
// 发出去之后这个对话就没有草稿了
function clearDraft(id) {
  const k = id || '__new';
  if (data.ui.drafts) delete data.ui.drafts[k];
  delete draftObjs[k];
  delete draftSegs[k];
}

function openSession(id) {
  // 对话在别的服务器上（从顶栏提醒、系统通知、搜索结果点进来）：连服务器一起切过去，不然界面上还是原来那台，容易以为在这台上操作
  const tgt = findSession(id);
  if (tgt && tgt.serverId && tgt.serverId !== data.currentServer && (data.servers || []).some((x) => x.id === tgt.serverId) && typeof switchServer === 'function') { switchServer(tgt.serverId, id); return; }
  if (typeof showView === 'function') showView('chat');
  useDraftFor(id);
  setTimeout(() => typeof filePane !== 'undefined' && filePane.follow(), 0);
  currentId = id;
  newChatGroup = null;
  if (typeof clearUnread === 'function') clearUnread(id);
  if (typeof seePending === 'function') seePending(findSession(id));
  renderAll();
  renderModel();
  if (typeof side !== 'undefined') { side.renderButtons(); side.renderPanel(); }
  // 打开对话时顺手核对一次：在别处接着聊过就把最新内容同步过来
  if (typeof syncBeforeSend === 'function') { const so = findSession(id); if (so && so.started && !live[id]) syncBeforeSend(so); }
  $('#input').focus();
}

// 新对话页上选的设置（发第一条消息时用来开会话）：工作目录、模型、思考强度；权限模式和计划模式沿用 side 的 newChatPerm、newChatPlan
let newChatOpts = { cwd: '', model: '', effort: null };
const NC_PERM = [['auto', 'auto', '自动'], ['default', 'manual', '默认'], ['bypassPermissions', 'bypass', '全部放行']];
function renderNewChatOpts() {
  const box = $('#new-chat-opts');
  if (!box) return;
  box.classList.toggle('hidden', !!currentId);
  if (currentId) return;
  const cwd = $('#nc-cwd');
  if (document.activeElement !== cwd) cwd.value = newChatOpts.cwd;
  const model = newChatOpts.model || newChatModel();
  const opts = [['default', '默认']];
  const seen = new Set(['default']);
  const add = (v, name) => { if (!v || seen.has(modelBase(v))) return; seen.add(modelBase(v)); opts.push([v, name]); };
  for (const [v, name] of modelChoices()) add(v, name);
  for (const v of ['opus', 'sonnet', 'haiku']) add(v, v.charAt(0).toUpperCase() + v.slice(1));
  add(model, modelLabel(model));
  $('#nc-model').innerHTML = opts.map(([v, name]) => `<option value="${esc(v)}"${modelBase(v) === modelBase(model) ? ' selected' : ''}>${esc(name)}</option>`).join('');
  const effort = newChatOpts.effort !== null ? newChatOpts.effort : data.settings.effort || '';
  $('#nc-effort').innerHTML = [['', '默认'], ...Object.entries(EFFORT_LABEL)].map(([v, name]) => `<option value="${v}"${v === effort ? ' selected' : ''}>${esc(name)}</option>`).join('');
  const perm = typeof side !== 'undefined' ? side.permOf(null) : 'auto';
  $('#nc-perm').innerHTML = NC_PERM.map(([v, k, name]) => `<option value="${v}"${k === perm ? ' selected' : ''}>${esc(name)}</option>`).join('');
  $('#nc-plan').checked = typeof side !== 'undefined' && !!side.newChatPlan;
}
$('#nc-cwd').oninput = (e) => { newChatOpts.cwd = e.target.value.trim(); if (typeof renderCwd === 'function') renderCwd(); };
$('#nc-model').onchange = (e) => { newChatOpts.model = e.target.value === 'default' ? '' : e.target.value; renderModel(); };
$('#nc-effort').onchange = (e) => { newChatOpts.effort = e.target.value; renderModel(); };
$('#nc-perm').onchange = (e) => {
  const x = NC_PERM.find((p) => p[0] === e.target.value);
  if (x && typeof side !== 'undefined') { side.newChatPerm = x[1]; side.renderButtons(); }
};
// 新对话页填的工作目录（没填用默认工作目录）在 VM 上的历史对话
$('#nc-history').onclick = () => {
  const d = newChatOpts.cwd || (typeof remoteInfo !== 'undefined' && remoteInfo.workdir) || '';
  if (typeof historyView !== 'undefined') historyView.openFor(d);
};
$('#nc-plan').onchange = (e) => { if (typeof side !== 'undefined') { side.newChatPlan = e.target.checked; side.renderButtons(); } };

function startNewChat(groupId) {
  newChatOpts = { cwd: '', model: '', effort: null };
  if (typeof showView === 'function') showView('chat');
  useDraftFor(null);
  if (typeof newChatCwd !== 'undefined') newChatCwd = null;
  setTimeout(() => typeof filePane !== 'undefined' && filePane.follow(), 0);
  currentId = null;
  newChatGroup = groupId || null;
  renderAll();
  renderModel();
  if (typeof side !== 'undefined') { side.renderButtons(); side.renderPanel(); }
  $('#input').focus();
}

function renderAll() {
  renderSidebar();
  if (typeof dock !== 'undefined') dock.switchTo(currentId); // 右侧面板跟着当前对话走
  renderTitle();
  renderMessages();
  renderComposerState();
  if (typeof renderTasksUi === 'function') renderTasksUi();
}

function fmtTokens(n) {
  if (!n) return '0';
  // 缩写后的数字也带千分位（17,404M），不然上万个 M 的时候数不清位数
  const f = (v, d) => v.toLocaleString('en-US', { maximumFractionDigits: d });
  if (n >= 1e6) return f(n / 1e6, 1) + 'M';
  if (n >= 1e3) return f(n / 1e3, n >= 1e5 ? 0 : 1) + 'k';
  return String(n);
}

function renderMeter() {
  const box = $('#ctx-meter');
  if (!box) return;
  const s = findSession(currentId);
  const u = s && s.usage;
  if (!u || !u.window) {
    box.classList.add('no-data');
    box.title = '发出消息后显示这个对话占用的上下文';
    box.querySelector('.ctx-text').textContent = '上下文 —';
    box.style.setProperty('--p', 0);
    syncSendRing(box);
    return;
  }
  const pct = Math.min(100, (u.context / u.window) * 100);
  box.classList.remove('no-data');
  box.classList.toggle('warn', pct >= 70);
  box.classList.toggle('full', pct >= 90);
  box.style.setProperty('--p', pct.toFixed(1));
  box.querySelector('.ctx-text').textContent = `${fmtTokens(u.context)} / ${fmtTokens(u.window)}`;
  box.title = `上下文已用 ${u.context.toLocaleString()} / ${u.window.toLocaleString()} tokens（${pct.toFixed(1)}%）${pct >= 70 ? '\n快满了：可以从某条回复分支出去，或者新开一个对话' : ''}`;
  syncSendRing(box);
}

// 雾灰主题：上下文占用画在输入框的底边上（不再单独占一格）。鼠标移到那条线上，有一个跟着鼠标走的半透明小提示显示当前占用；点一下才打开详情面板（明细、压缩按钮）
function syncSendRing(box) {
  const body = document.querySelector('.composer-body');
  if (!body) return;
  // 这条线不能放进输入框里面：输入框内容多了会自己滚动，线会跟着滚走。放在输入框和底栏之间一个不占高度的容器里，往上贴到输入框的底边上
  let line = document.querySelector('.ctx-line');
  if (!line) {
    const wrap = el('div', 'ctx-line-wrap');
    line = el('button', 'ctx-line', '<i><b></b></i>');
    line.type = 'button';
    line.tabIndex = -1;
    line.onclick = (e) => { e.stopPropagation(); tip.classList.remove('on'); if (typeof openContextPanel === 'function') openContextPanel(); };
    // 鼠标移到线上：只显示一个跟着鼠标走的半透明小提示（当前占用）；点一下才打开详情面板
    const tip = el('div', 'ctx-float');
    document.body.appendChild(tip);
    const place = (e) => {
      const w = tip.offsetWidth || 150;
      tip.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, e.clientX + 12)) + 'px';
      tip.style.top = e.clientY - 38 + 'px';
    };
    line.onmouseenter = (e) => { if (document.querySelector('.ctx-pop')) return; tip.textContent = line.dataset.tip || ''; tip.classList.add('on'); place(e); };
    line.onmousemove = place;
    line.onmouseleave = () => tip.classList.remove('on');
    wrap.appendChild(line);
    body.parentNode.insertBefore(wrap, body.nextSibling);
  }
  const wrap = line.parentNode;
  // 上下文用量的 testid 给当前主题里看得见的那个：雾灰主题是这条线，默认主题是 #ctx-meter
  const slate = document.documentElement.dataset.ui === 'slate';
  if (slate) { line.dataset.testid = 'context-usage'; delete box.dataset.testid; }
  else { box.dataset.testid = 'context-usage'; delete line.dataset.testid; }
  const p = parseFloat(box.style.getPropertyValue('--p')) || 0;
  wrap.style.setProperty('--p', p);
  const lvl = box.classList.contains('full') ? 'full' : box.classList.contains('warn') ? 'warn' : '';
  wrap.classList.toggle('warn', lvl === 'warn');
  wrap.classList.toggle('full', lvl === 'full');
  const none = box.classList.contains('no-data');
  wrap.classList.toggle('no-data', none);
  const cs = findSession(currentId);
  const cu = cs && cs.usage;
  line.dataset.tip = none || !cu ? '上下文：发出消息后显示' : `上下文 ${p < 10 ? p.toFixed(1) : Math.round(p)}% · ${fmtTokens(cu.context)} / ${fmtTokens(cu.window)}`;
}

function renderComposerState() {
  renderMeter();
  renderModel(); // 模型标签永远跟着当前对话：以前只有点开对话、点新对话时才刷新，切换服务器、删掉当前对话后还停在上一个对话的模型上
  if (typeof renderCapsButton === 'function') renderCapsButton();
  renderSendStop();
  renderQueue();
}

// 回复中：输入框里实时显示这一轮已经用了多久
function renderRunTimer() {
  const t = $('#run-timer');
  if (!t) return;
  const s = currentId && live[currentId] ? findSession(currentId) : null;
  const m = s && s.messages[s.messages.length - 1];
  const on = !!(m && m.role === 'assistant' && m.ts && typeof fmtDur === 'function');
  t.classList.toggle('hidden', !on);
  if (on) t.textContent = '已用 ' + fmtDur(Date.now() - m.ts);
}
setInterval(renderRunTimer, 1000);

// 发送和停止共用一个位置：回复中且输入框是空的显示「停止」，输入了内容就变回「发送」（排队）
function renderSendStop() {
  const running = !!(currentId && live[currentId]);
  $('#composer').classList.toggle('running', running);
  renderRunTimer();
  const hasInput = !!($('#input').value.trim() || pending.length || composerSegs.length);
  $('#btn-stop').classList.toggle('hidden', !running || hasInput);
  $('#btn-send').classList.toggle('hidden', running && !hasInput);
  $('#btn-send').title = running ? '排队：这一轮回复完自动发出' : pending.some((p) => p.status === 'uploading') ? '文件上传完后自动发送' : '发送';
  $('#btn-send').classList.toggle('queue', running);
}

// ---------- 模型 ----------
// 模型和思考强度都向服务器上的 Claude Code 要（和 /model 一样的列表），按服务器缓存；
// 列表里没有的老模型可以自己填模型 ID
const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
const EFFORT_DESC = { low: '最快、最省额度', xhigh: '写代码、多步骤任务', max: '最慢、最费额度' };
// 模型和思考强度每个对话各记各的：对话建出来那一刻就记在它自己身上，之后只有在这个对话里改才会变；
// 没打开对话（新对话页）时切换的是「新对话的默认」，只管以后新建的对话。
// 没记模型的对话（老版本留下的、从服务器导入的）按它自己上一轮实际用的，绝不跟着「新对话的默认」变：
// 以前是跟着变的——在新对话页给某个新对话选了 Fable，所有没记模型的老对话下一条消息都悄悄改用了 Fable
// 上一轮实际用的型号
const lastUsedModel = (s) => { const m = s && s.lastInit && s.lastInit.model; return m && /^claude-[a-z0-9.\-]+(\[1m\])?$/i.test(m) ? with1m(m) : ''; };
// 「default」= 不指定模型、交给服务器上的 Claude Code 自己决定。它的默认会跟着在终端里敲过的 /model 变（比如变成 Fable），
// 而界面上显示的还是列表里的推荐型号，所以不再把它当成一个确定的选择：记成 default 的对话和没记的一样，按自己上一轮实际用的来
const knownModel = (m) => !!m && m !== 'default';
const newChatModel = () => (knownModel(data.settings.model) ? data.settings.model : defaultModel());
// 新对话页上：页面里单独选过的模型（newChatOpts）优先，顶栏和页面显示的、开会话用的是同一个
const modelOf = (s) => (s ? (knownModel(s.model) ? s.model : lastUsedModel(s) || newChatModel()) : (!currentId && newChatOpts.model) || newChatModel());
// 没单独选过模型时用最高档的：Opus（不跟着 Claude Code 的默认走，有的服务器上它指向 Sonnet），并且带 1M 上下文。
// Fable 更贵，需要时自己在选择器里选。模型列表还没读到也明确指定 Opus，不交给 Claude Code 自己决定：
// 它的默认会跟着在终端里敲过的 /model 走（比如被改成了 Fable），软件里的对话不能因此悄悄换模型
function defaultModel() {
  const e =(modelList() || []).find((m) => m.value !== 'default' && familyOf(m.resolved || m.value) === 'opus');
  return e ? with1m(e.value) : 'opus[1m]';
}
// 强度同理：对话用它自己记的（没记就是默认档），新对话页用「新对话的默认」
const effortOf = (s) => (s ? s.effort || '' : !currentId && newChatOpts.effort !== null ? newChatOpts.effort : data.settings.effort || '');
// 这个对话实际要传给 Claude 的强度：模型不支持这一档就不传
const runEffort = (s) => (!s.effort ? '' : effortLevels(s.model).includes(s.effort) || !modelInfo(s.model) ? s.effort : '');
// 还不知道以前用什么模型的对话（导入后没在这边跑过）：去服务器上它的会话记录里查。查到就记在对话上
const modelAsking = new Map(); // 对话 → 'asking' 正在查 / 'unknown' 查过了没查到
async function settleSessionModel(s, forSend) {
  if (!s || knownModel(s.model)) return;
  const local = lastUsedModel(s);
  if (local) { s.model = local; return; }
  if (s.started && s.claudeId) {
    const r = await Promise.race([
      api.historyStat(s.claudeId, typeof srvOf === 'function' ? srvOf(s) : null).catch(() => null),
      new Promise((res) => setTimeout(() => res(null), forSend ? 6000 : 15000)),
    ]);
    if (knownModel(s.model)) return; // 等的这会儿自己选了
    if (r && r.ok && r.model) { s.model = with1m(r.model); return; }
  }
  if (forSend) {
    s.model = with1m(newChatModel());
    if (s.started) toast(`没查到这个对话以前用的模型，这次用 ${modelLabel(s.model)}`, 5000);
  }
}
// 一次性整理：没记模型的老对话、记成「跟随 Claude Code 默认」的对话，按各自上一轮实际用的模型定下来
function migrateSessionModels() {
  let n = 0;
  for (const s of data.sessions || []) {
    if (knownModel(s.model)) continue;
    const m = lastUsedModel(s);
    if (m) { s.model = m; n++; }
  }
  return n;
}
// 对话的 Claude 进程还活着（正在回复，或回复完了在等后台任务）时改了模型 / 强度：进程是带着旧模型启动的，
// 要让它当场换过去，否则之后交给它的消息还是旧模型在处理。返回 false = 换不了（很老的 Claude Code、Windows 主机）
function syncRunModel(s) {
  const lv = live[s.id];
  if (!lv || !knownModel(s.model) || !lv.model) return Promise.resolve(true);
  const model = with1m(s.model);
  const effort = runEffort(s);
  if (lv.model === model && (lv.effort || '') === effort) return Promise.resolve(true);
  const want = `${model}|${effort}`;
  if (lv.syncing && lv.syncWant === want) return lv.syncing;
  lv.syncWant = want;
  lv.syncing = (async () => {
    const r = await api.setRunModel({ sessionId: s.id, model, effort }).catch(() => null);
    if (live[s.id] !== lv) return true; // 这一轮已经结束：下一轮启动时自然用新的
    if (lv.syncWant !== want) return syncRunModel(s); // 等的这会儿又改了一次
    lv.syncing = null;
    if (r && r.ok) { lv.model = model; lv.effort = effort; lv.modelStale = false; return true; }
    lv.modelStale = true;
    return false;
  })();
  return lv.syncing;
}
const currentModel = () => modelOf(typeof currentId !== 'undefined' && currentId ? findSession(currentId) : null);
const currentEffort = () => effortOf(typeof currentId !== 'undefined' && currentId ? findSession(currentId) : null);
const modelsKey = () => (typeof curServer === 'function' && curServer() ? curServer().id : '_');
const modelList = () => ((data.ui.models || {})[modelsKey()] || {}).list || null;
const modelBase = (v) => String(v || '').replace(/\[.*\]$/, '');
// 支持 1M 上下文的模型（除 Haiku 外）默认用 1M 版本：选模型时自动带上 [1m]
const supports1m = (v) => !!v && v !== 'default' && !/haiku/i.test(modelBase(v));
const with1m = (v) => (supports1m(v) && !/\[1m\]$/.test(v) ? v + '[1m]' : v);
// 设置页和输入框旁选择器共用的候选：先是 Claude Code 列表里的各系列，再是 Anthropic 列表里的各个具体版本（Sonnet 5.5 等）
function modelChoices() {
  const out = [];
  const seen = new Set();
  const add = (value, name) => { const v = with1m(value); if (seen.has(modelBase(v))) return; seen.add(modelBase(v)); out.push([v, name]); };
  for (const m of modelList() || []) {
    if (m.value === 'default' || /^claude-.*-\d{8}$/.test(m.value)) continue;
    const f = modelBase(m.value);
    if (!/^[a-z]+$/.test(f)) continue;
    add(f, modelLabel(f));
  }
  return out.map(([v, n]) => [v, n + (supports1m(v) ? '（1M 上下文）' : '')]);
}
// 当前选的模型在列表里对应哪一项（opus 和 opus[1m] 算同一个）
function modelInfo(value) {
  const list = modelList();
  if (!list) return null;
  return list.find((x) => x.value === value) || list.find((x) => modelBase(x.value) === modelBase(value)) || null;
}
// 这个模型能选哪几档强度：列表里写了就按列表；还没读到列表时，除 Haiku 外按常见的五档
function effortLevels(value) {
  const info = modelInfo(value);
  if (info) return info.efforts;
  return /haiku/i.test(value) ? [] : ['low', 'medium', 'high', 'xhigh', 'max'];
}
const effortSupported = (value) => effortLevels(value).length > 0;
// 实际要传的强度：当前模型不支持这一档就不传（用默认）
const effortFor = (value) => (effortLevels(value).includes(currentEffort()) ? currentEffort() : '');

async function loadModels(force, quiet) {
  const key = modelsKey();
  const cached = (data.ui.models || {})[key];
  if (!force && cached && Date.now() - cached.at < 12 * 3600 * 1000) return cached.list;
  const r = await api.claudeModels();
  if (!r.ok) { if (force && !quiet) toast('读取模型列表失败：' + r.message, 5000); return null; }
  data.ui.models = data.ui.models || {};
  data.ui.models[key] = { list: r.models, at: Date.now() };
  // 斜杠命令也是这一次拿到的（账号在 VM 上就去掉了，不传回来）
  data.ui.commands = data.ui.commands || {};
  if (r.commands) data.ui.commands[key] = r.commands;
  save();
  renderModel();
  return r.models;
}

// claude-opus-5-5[1m] -> Opus 5.5；claude-haiku-4-5-20251001 -> Haiku 4.5
function prettyModel(id) {
  const parts = String(id).replace(/\[.*\]$/, '').replace(/^claude-/, '').split('-').filter((p) => !/^\d{8}$/.test(p));
  if (!parts.length) return id;
  const name = parts[0].charAt(0).toUpperCase() + parts[0].slice(1);
  return parts.length > 1 ? `${name} ${parts.slice(1).join('.')}` : name;
}

// 输入框旁显示的名字：用实际对应的型号（Opus 5.5、Sonnet 5…）
function modelLabel(value) {
  const info = modelInfo(value);
  if (info && info.resolved) return prettyModel(info.resolved);
  const known = data.ui.modelIds && data.ui.modelIds[value];
  if (known) return prettyModel(known);
  if (value === 'default') return '默认模型';
  return /^claude-/.test(value) ? prettyModel(value) : value.charAt(0).toUpperCase() + value.slice(1);
}

function renderModel() {
  const s = currentId ? findSession(currentId) : null;
  // 选择器是为哪个对话打开的就只改哪个：当前对话换了，开着的选择器关掉
  if (typeof modelPicker !== 'undefined') modelPicker.follow();
  // 导入后没在这边跑过的对话：先去服务器查它以前用的模型，查到之前不显示「新对话默认」那个名字（会让人以为它要用那个）
  if (s && !knownModel(s.model) && !lastUsedModel(s) && s.started && modelAsking.get(s.id) !== 'unknown') {
    if (!modelAsking.has(s.id)) {
      modelAsking.set(s.id, 'asking');
      settleSessionModel(s, false).then(() => {
        // 查不到的（服务器连不上、记录里没有回复）这次运行里不再反复查；发消息时还会再查一次
        if (knownModel(s.model)) { modelAsking.delete(s.id); save(s.id); } else modelAsking.set(s.id, 'unknown');
        if (s.id === currentId) renderModel();
      });
    }
    $('#model-name').textContent = '读取模型…';
    return;
  }
  const m = modelOf(s);
  const e = effortLevels(m).includes(effortOf(s)) ? effortOf(s) : '';
  $('#model-name').textContent = modelLabel(m) + (e ? ' · ' + (EFFORT_LABEL[e] || e) : '');
}

// sid：改哪个对话（null = 新对话的默认）。不传就是当前看的对话；选择器会把打开它时的对话传进来，
// 这样选择器开着的时候当前对话被换掉（点通知跳转、快捷输入、Cmd+N），改动也不会落到别的对话上
function modelTarget(sid) {
  if (sid === undefined) sid = currentId || null;
  return sid ? findSession(sid) || false : null;
}
// 改了正在跑的对话：让它的 Claude 进程也换过去；换不了就明说
function syncRunModelUi(s) {
  if (!live[s.id]) return;
  syncRunModel(s).then((ok) => { if (!ok && live[s.id]) toast(`「${s.title}」这一轮还在跑，它用的 Claude Code 不支持中途换模型：这一轮结束后才会换成 ${modelLabel(s.model)}`, 7000); });
}
// 对话已经开了会话：切换发给中转端（下一次调用模型起生效）。失败时恢复成原来的设置并明说
function pushControl(s, call, revert, what) {
  if (!s || !s.deepseaSid) return;
  call().then((r) => {
    if (r && r.ok) return;
    revert();
    save(s.id);
    if (s.id === currentId) { renderModel(); if (typeof side !== 'undefined') side.renderButtons(); }
    toast(`${what}切换失败：${(r && r.message) || '中转端没有回应'}，仍用原来的设置`, 6000);
  }, () => {});
}

function setModel(id, sid) {
  const s = modelTarget(sid);
  if (s === false) return toast('这个对话已经不在了');
  // 选的是「默认」（斜杠菜单里有这一项）：记成它现在实际对应的型号，显示的和实际用的才是同一个
  if (id === 'default') { const d = modelInfo('default'); id = d && d.resolved ? with1m(d.resolved) : defaultModel(); }
  const cur = effortOf(s);
  const lost = cur && !effortLevels(id).includes(cur);
  const prev = s ? s.model : null;
  if (s) s.model = id;
  // 新对话的默认：页面里单独选的作废，两处都显示这次选的
  else { data.settings.model = id; newChatOpts.model = ''; renderNewChatOpts(); }
  save();
  renderModel();
  if (s && s.deepseaSid) {
    pushControl(s, () => api.setRunModel({ sessionId: s.id, model: id }), () => { if (s.model === id) s.model = prev; }, '模型');
    if (live[s.id]) { live[s.id].model = id; live[s.id].modelStale = false; }
  } else if (s) syncRunModelUi(s);
  toast(`${s ? (s.id === currentId ? '这个对话' : `「${s.title}」`) : '以后新建的对话'}改用 ${modelLabel(id)}${lost ? '（这个模型不支持当前的思考强度，按默认处理）' : ''}`);
}

function setEffort(id, quiet, sid) {
  const s = modelTarget(sid);
  if (s === false) return toast('这个对话已经不在了');
  const prev = s ? s.effort : null;
  if (s) s.effort = id;
  else { data.settings.effort = id; newChatOpts.effort = null; renderNewChatOpts(); }
  save();
  renderModel();
  if (s && s.deepseaSid) {
    pushControl(s, () => api.setRunEffort({ sessionId: s.id, effort: id }), () => { if (s.effort === id) s.effort = prev; }, '思考强度');
    if (live[s.id]) live[s.id].effort = id;
  } else if (s) syncRunModelUi(s);
  if (!quiet) toast(id ? `${s ? '这个对话' : '以后新建的对话'}的思考强度改为「${EFFORT_LABEL[id] || id}」，从下一条消息开始生效` : '思考强度恢复默认');
}

async function customModel(sid) {
  // 先记下是给哪个对话填的：填的过程中当前对话换了，也只改原来那个
  if (sid === undefined) sid = currentId || null;
  const cur = modelOf(modelTarget(sid) || null);
  const id = await promptModal('自定义模型', '填 Claude Code 能识别的模型名，比如 claude-opus-4-6、claude-sonnet-4-6（/model 列表里没有的老模型可以这样用）', modelInfo(cur) ? '' : cur);
  if (id == null) return;
  const v = id.trim();
  if (!/^[a-z0-9.\-\[\]]+$/i.test(v)) return toast('模型名只能包含字母、数字、点、短横线');
  setModel(v, sid);
}

// 模型选择弹窗见 modelpicker.js

// ---------- 附件 ----------
function renderAttachments() {
  if (typeof renderSendStop === 'function') renderSendStop();
  const box = $('#attachments');
  box.innerHTML = '';
  for (const p of pending) {
    const c = el('span', 'chip' + (p.status === 'error' ? ' error' : '') + (p.thumb ? ' has-thumb' : '') + (p.status === 'done' && !p.isDir ? ' link' : ''));
    c.title = p.status === 'error' ? p.message : p.status === 'done' ? (p.isDir ? p.remotePath : '点击预览：' + p.remotePath) : p.localPath;
    // 图片显示缩略图；上传中显示百分比；传完可以点开预览
    let inner = p.thumb ? `<img class="chip-thumb" src="${p.thumb}" alt="" />` : icon(p.isDir ? 'folder' : 'file');
    inner += `<span class="cname">${esc(p.name)}</span>`;
    if (p.status === 'uploading') inner += `<span class="bar"><i style="width:${Math.round((p.progress || 0) * 100)}%"></i></span><span class="fmeta">上传中 ${Math.round((p.progress || 0) * 100)}%</span>`;
    else if (p.status === 'done') inner += `<span class="fmeta">${p.isDir ? p.count + ' 个文件 · ' : ''}${fmtSize(p.size)}</span>`;
    else inner += '<span>上传失败</span>';
    c.innerHTML = inner;
    c.dataset.testid = 'composer-attachment';
    c.dataset.name = p.name;
    if (p.status === 'done' && !p.isDir && typeof openFile === 'function') c.onclick = (e) => { if (!e.target.closest('.x')) openFile(p.remotePath); };
    const x = el('button', 'x', icon('close'));
    x.title = '移除';
    x.onclick = () => { pending = pending.filter((q) => q !== p); renderAttachments(); };
    c.appendChild(x);
    box.appendChild(c);
  }
  renderComposerState();
}

// 附件传到对话的工作目录下（还没发出的新对话用新对话页上选的文件夹，见 cwd.js 的 chatCwd）
const uploadCwd = () => (typeof chatCwd === 'function' && chatCwd()) || null;

async function addFiles(paths) {
  paths = paths.filter(Boolean);
  if (!paths.length) return;
  const items = paths.map((localPath) => ({
    uploadId: uid(),
    localPath,
    name: localPath.split(/[\\/]/).pop(),
    status: 'uploading',
    progress: 0,
  }));
  pending.push(...items);
  renderAttachments();
  // 图片附件做缩略图
  items.forEach((p) => api.thumb(p.localPath).then((t) => { if (t) { p.thumb = t; renderAttachments(); } }));
  await Promise.all(items.map((p) => (p.promise = (async () => {
    const r = await api.upload(p.uploadId, p.localPath, uploadCwd());
    if (r.ok) Object.assign(p, { status: 'done', remotePath: r.remotePath, promptPath: r.promptPath, size: r.size, isDir: !!r.isDir, count: r.count, local: !!r.local });
    else Object.assign(p, { status: 'error', message: r.message });
    renderAttachments();
    if (!r.ok) toast(`${p.name} 上传失败：${r.message}`, 4000);
  })())));
}

api.onProgress(({ uploadId, done, total }) => {
  const p = pending.find((q) => q.uploadId === uploadId);
  if (!p) return;
  p.progress = total ? done / total : 0;
  const chips = $('#attachments').children;
  const i = pending.indexOf(p);
  const bar = chips[i] && chips[i].querySelector('.bar i');
  if (bar) bar.style.width = Math.round(p.progress * 100) + '%';
});

// ---------- 发送 ----------
// payload：排队消息出队时直接传入 { text, files, sid }；不传则读输入框
function buildPrompt(text, files) {
  let prompt = text || '请查看我上传的文件。';
  if (files.length) {
    const dirs = files.filter((f) => f.isDir).length;
    prompt += `\n\n[我${files.every((f) => f.local) ? '附上了' : '上传了'} ${files.length - dirs ? files.length - dirs + ' 个文件' : ''}${dirs && files.length - dirs ? '和 ' : ''}${dirs ? dirs + ' 个文件夹' : ''}${files.every((f) => f.local) ? '' : '到服务器'}，路径如下，请直接读取]\n` + files.map((f) => `- ${f.promptPath || f.remotePath}${f.isDir ? '（文件夹，里面有 ' + f.count + ' 个文件）' : ''}`).join('\n');
  }
  return prompt;
}

// 写进正在运行的 Claude；做不到（比如 Windows 主机、这一轮已经在收尾）就返回 false，按排队处理
// 回复进行中发的消息：写进正在运行的 Claude，它在下一步（下一次调用模型）开始时读到。
// 和终端里一样，读到之前先挂在对话底部（已送到 Claude），读到那一刻才落到对话里：前面是它读到前做的事，后面是读到后的
async function mergeIntoRun(s, text, files, fromInput = true) {
  const r = await api.sendInput({ sessionId: s.id, prompt: buildPrompt(text, files) });
  if (!r.ok) return false;
  bumpSession(s);
  s.merged = s.merged || [];
  s.merged.push({ id: uid(), text, files: files.map((f) => ({ name: f.name, remotePath: f.remotePath, promptPath: f.promptPath, size: f.size, thumb: f.thumb || undefined })), ts: Date.now() });
  s.updatedAt = Date.now();
  if (fromInput) {
    $('#input').value = '';
    autoGrow();
    pending = [];
    renderAttachments();
  }
  save(s.id);
  if (s.id === currentId) { renderQueue(); renderSidebar(); } else renderSidebar();
  return true;
}

// Claude 读到了回复进行中发的消息：这一刻落到对话里。之前的助手消息到此为止，后面的输出另起一条
function settleMerged(s, lv) {
  if (!s.merged || !s.merged.length) return;
  const last = s.messages[s.messages.length - 1];
  if (last && last.role === 'assistant' && !(last.blocks || []).length && !last.error) s.messages.pop();
  else if (last && last.role === 'assistant') last.doneAt = last.doneAt || Date.now();
  for (const q of s.merged) s.messages.push({ role: 'user', text: q.text, merged: true, files: q.files || [], ts: q.ts });
  s.messages.push({ role: 'assistant', blocks: [], ts: Date.now() });
  s.merged = [];
  if (lv) { lv.newText = false; lv.replied = false; lv.thinking = true; }
  save(s.id);
  if (s.id === currentId) renderAll();
}

async function injectMessage(s, text, files, fromInput) {
  const r = await api.sendInput({ sessionId: s.id, prompt: buildPrompt(text, files) });
  if (!r.ok) return false;
  bumpSession(s);
  s.messages.push({ role: 'user', text, files: files.map((f) => ({ name: f.name, remotePath: f.remotePath, promptPath: f.promptPath, size: f.size, thumb: f.thumb || undefined })), ts: Date.now() });
  s.messages.push({ role: 'assistant', blocks: [], ts: Date.now() });
  s.updatedAt = Date.now();
  live[s.id] = { ...live[s.id], thinking: true, replied: false, newText: false, verb: null, tokBase: live[s.id].tokAll || 0, tok: 0, tokShown: 0 };
  if (fromInput) {
    $('#input').value = '';
    autoGrow();
    pending = [];
    renderAttachments();
  }
  save(s.id);
  if (s.id === currentId) renderAll(); else renderSidebar();
  return true;
}

async function sendMessage(payload) {
  const input = $('#input');
  const uploading = payload ? [] : pending.filter((p) => p.status === 'uploading');
  if (uploading.length) {
    if (sendMessage.waiting) return;
    sendMessage.waiting = true;
    toast('文件上传完后会自动发送');
    await Promise.all(uploading.map((p) => p.promise));
    sendMessage.waiting = false;
    return sendMessage();
  }
  // payload 只认排队消息那种 { text, files, sid }；别的（比如误传进来的点击事件）一律当成「读输入框」
  if (payload && !(typeof payload.text === 'string' || Array.isArray(payload.files))) payload = null;
  let text = payload ? payload.text || '' : input.value.trim();
  const files = payload ? payload.files || [] : pending.filter((p) => p.status === 'done');
  if (!text && !files.length && !(!payload && composerSegs.length)) return;
  // 旁问模式、/btw /plan /fork /subtask
  if (!payload && typeof side !== 'undefined') {
    const r = side.intercept(text, files);
    if (r === true) return;
    if (typeof r === 'string') text = r;
  }
  // 没连上 VM：不发，输入框里的内容（包括引用卡片）留着，所以在拼引用之前查（p1c 审查意见 R6）；排队的消息等连上后再发
  if (vmState !== 'connected') {
    if (!payload) toast('没连上 VM，消息没有发出去：等连上后再发', 4000);
    else {
      // 排队的消息出队时没连上：放回队首，下一轮结束或重新发送时再发
      const qs = findSession(payload.sid);
      if (qs) { qs.queue = [{ id: uid(), text: payload.text || '', files: payload.files || [] }, ...(qs.queue || [])]; save(qs.id); }
    }
    return;
  }

  // 输入框里的引用卡片和前后写的文字：按在输入框里从上到下的顺序拼在一起，主输入框的文字在最后
  if (!payload && composerSegs.length) {
    if (!composerSegs.some((x) => x.k === 't' && x.text.trim()) && !text && !files.length) { toast('在引用下面写点内容再发送'); $('#input').focus(); return; }
    text = composerText(text);
    composerSegs = [];
    renderSegs();
  }
  let s = findSession(payload ? payload.sid : currentId);
  // 在「历史版本」里的对话接着发消息：说明还要用，回到原来的分组
  if (s && s.history) { delete s.history; delete s.order; renderSidebar(); }
  // 标了完成的对话又发消息：说明还没完，放回列表
  if (s && s.mark === 'done') { delete s.mark; renderSidebar(); }
  // 这个对话的 Claude 还在跑，而模型 / 强度在它启动之后改过：先让它换过去，再把消息交给它（否则还是旧模型在处理）
  if (s && live[s.id] && !(await syncRunModel(s)) && live[s.id] && !live[s.id].staleTold) {
    live[s.id].staleTold = true;
    toast(`「${s.title}」这一轮还在跑，换不了模型：这条消息仍由原来的模型处理，这一轮结束后才换成 ${modelLabel(s.model)}`, 7000);
  }
  // 主回复已经结束、只是在等后台任务：直接发给正在运行的 Claude，马上开始新的一轮
  if (s && live[s.id] && live[s.id].replied && (await injectMessage(s, text, files, !payload))) return;
  // 正在回复：和 Claude Code 原生一样，直接交给正在工作的 Claude，它在下一步读到后合并进当前的工作；
  // 写不进去（这一轮刚好结束、Windows 服务器的旧模式）才退回本地排队
  if (s && live[s.id] && !payload && (await mergeIntoRun(s, text, files))) return;
  // 先排队，这一轮结束后自动发出（排队期间可以撤回）
  if (s && live[s.id] && !payload) {
    s.queue = s.queue || [];
    s.queue.push({ id: uid(), text, files: files.map((f) => ({ name: f.name, remotePath: f.remotePath, promptPath: f.promptPath, size: f.size, status: 'done' })) });
    input.value = '';
    autoGrow();
    pending = [];
    renderAttachments();
    save();
    renderQueue();
    toast('已排队，这一轮回复完会自动发出，发出前可以撤回');
    return;
  }
  // 发之前先核对：这个对话在别处（终端、别的电脑、手机）接着聊过的话，先把最新内容同步过来
  // 最多等 2.5 秒：服务器慢的时候不能让回车像没反应一样，等不到就直接发（核对结果作废，不会回头盖掉这条）
  if (s && s._sendWait) return toast('正在核对这个对话的最新内容，马上发出…', 2500);
  if (s && s.started && typeof syncBeforeSend === 'function') {
    s._sendWait = true;
    const tip = setTimeout(() => toast('正在核对这个对话的最新内容…', 2500), 500);
    delete s._noSync;
    try { await Promise.race([syncBeforeSend(s), new Promise((r) => setTimeout(r, 2500))]); } catch (_) {}
    clearTimeout(tip);
    s._noSync = true;
    delete s._sendWait;
  }
  if (!s) {
    s = {
      id: uid(),
      title: (text || files[0].name).replace(/\s+/g, ' ').slice(0, 30),
      groupId: newChatGroup,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      started: false,
      claudeId: null,
      serverId: data.currentServer || null,
      cwd: newChatOpts.cwd || (typeof chatCwd === 'function' && chatCwd()) || null,
      caps: newChatCaps ? JSON.parse(JSON.stringify(newChatCaps)) : null,
      // 设置里的额外说明只对新对话生效：开对话时记下这一份，之后接上会话一直用它
      appendPrompt: String(data.settings.appendPrompt || ''),
      // 模型和强度在建出来这一刻就定下（新对话页上选的那一组），之后默认再怎么改都不影响它
      model: newChatOpts.model || with1m(newChatModel()),
      effort: newChatOpts.effort !== null ? newChatOpts.effort : data.settings.effort || '',
      messages: [],
    };
    s.claudeId = s.id;
    newChatCaps = null;
    if (typeof side !== 'undefined' && side.newChatPlan) { s.planMode = true; side.newChatPlan = false; }
    if (typeof side !== 'undefined') { s.permMode = side.newChatPerm || side.defaultPerm(); side.newChatPerm = null; }
    if (s.cwd) rememberCwd(s.cwd);
    newChatCwd = null;
    newChatOpts = { cwd: '', model: '', effort: null };
    data.sessions.push(s);
    currentId = s.id;
    clearDraft(null);
    draftKey = s.id;
    newChatGroup = null;
  }

  const prompt = buildPrompt(text, files);

  const userMsg = { role: 'user', text, files: files.map((f) => ({ name: f.name, remotePath: f.remotePath, promptPath: f.promptPath, size: f.size })), ts: Date.now() };
  const replyMsg = { role: 'assistant', blocks: [], ts: Date.now() };
  s.messages.push(userMsg, replyMsg);
  s.updatedAt = Date.now();
  const prevLive = live[s.id];
  live[s.id] = { thinking: true, since: Date.now() };
  if (!payload) {
    input.value = '';
    autoGrow();
    pending = [];
    renderAttachments();
    clearDraft(s.id);
  }
  renderAll();
  save();

  const fail = (message) => {
    const msg = s.messages[s.messages.length - 1];
    msg.error = message;
    delete live[s.id];
    save(s.id); // 可能不是正在看的对话：显式标这个对话，否则错误信息存不下来
    if (s.id === currentId) renderAll(); else renderSidebar();
  };
  // 没记模型的老对话 / 导入的对话：按它自己以前实际用的定下来（本地记过上一轮的用那个，否则去服务器的会话记录里查），
  // 都查不到才用新对话的默认，并且明说
  if (!knownModel(s.model)) await settleSessionModel(s, true);
  s.model = with1m(s.model); // 能用 1M 的都用 1M，没有开关
  const effort = runEffort(s);
  live[s.id].model = s.model;
  live[s.id].effort = effort;
  // 没记额外说明的对话（升级前建的）：第一次开会话时记下现在设置里的，以后改设置不再影响它
  if (typeof s.appendPrompt !== 'string') { s.appendPrompt = String(data.settings.appendPrompt || ''); save(s.id); }
  const r = await api.run({
    sessionId: s.id,
    deepseaSid: s.deepseaSid || null,
    lastSeq: s.lastSeq || 0,
    claudeId: s.claudeId || s.id,
    isNew: !s.started && !s.pendingFork,
    fork: s.pendingFork || null,
    prompt,
    model: s.model,
    effort,
    caps: s.caps || null,
    appendPrompt: typeof s.appendPrompt === 'string' ? s.appendPrompt : null,
    cwd: s.cwd || null,
    plan: !!s.planMode,
    perm: typeof side !== 'undefined' ? side.permOf(s) : 'auto',
    subagentModel: data.settings.subagentModelOn ? data.settings.subagentModel || (/^claude-/.test(defaultModel()) ? defaultModel() : '') : '',
  });
  if (!r.ok && r.busy) {
    // 上一轮其实还没完全结束（软件这边以为结束了）：撤回刚加的这两条，改成排队，这一轮结束后自动发出，不报错
    s.messages = s.messages.filter((m) => m !== userMsg && m !== replyMsg);
    s.queue = s.queue || [];
    s.queue.push({ id: uid(), text, files: userMsg.files.map((f) => ({ ...f, status: 'done' })) });
    live[s.id] = prevLive || { thinking: false, replied: true, since: Date.now() };
    save(s.id);
    if (s.id === currentId) { renderAll(); if (typeof renderQueue === 'function') renderQueue(); } else renderSidebar();
    toast('上一轮还在收尾，这条已排队，结束后自动发出', 4000);
    return;
  }
  if (!r.ok && r.offline) {
    // 刚好断开了：撤回刚加的这两条，内容放回输入框
    s.messages = s.messages.filter((m) => m !== userMsg && m !== replyMsg);
    if (prevLive) live[s.id] = prevLive; else delete live[s.id];
    if (!payload && !$('#input').value) { $('#input').value = text; autoGrow(); }
    save(s.id);
    if (s.id === currentId) renderAll(); else renderSidebar();
    toast(r.message || '没连上 VM，消息没有发出去：等连上后再发', 4000);
    return;
  }
  if (!r.ok) fail(r.message);
}

// 卡片在别处结束（settled）：本窗口回答的标已回答，别处回答的标「已在别处回答」，作废的标「已作废」
function settleCard(s, ev) {
  const state = ev.byMe ? 'answered' : ev.outcome === 'cancelled' ? 'cancelled' : 'answered-elsewhere';
  for (const m of s.messages) {
    for (const b of m.blocks || []) {
      for (const c of [b.ask, b.plan, b.perm]) {
        if (!c || c.requestId !== ev.requestId) continue;
        if (c.state === 'pending' || c.state === 'answering') c.state = state;
        else if (!ev.byMe && c.state !== state && !/^(answered|allowed|denied|approved|rejected|skipped)$/.test(c.state)) c.state = state;
      }
    }
  }
}

function onRunEventInner({ sessionId, ev, seq }) {
  const s = findSession(sessionId);
  if (!s) return;
  // 收到的最后一个事件序号：重启后从这里接着订阅（p1c design.md 决策 5「本机记录」）
  if (typeof seq === 'number' && seq > (s.lastSeq || 0)) { s.lastSeq = seq; markDirty(sessionId); }
  // 开了会话：记下中转端的会话 sid
  if (ev.type === 'bound') {
    if (s.deepseaSid !== ev.sid) { s.deepseaSid = ev.sid; s.lastSeq = 0; }
    save(s.id);
    if (sessionId === currentId) renderSidebar();
    return;
  }
  // 不是这个窗口发起的一轮（claude 自己开的、接回时正在进行的）：像自己发起时一样开始显示
  if (ev.type === 'turn') {
    if (live[sessionId]) return;
    // 接回时这一轮在退出前已经开始：补发的输出接在那条没写完的回复后面（工具结果要找到同一条里的工具调用）
    const last = s.messages[s.messages.length - 1];
    if (!(last && last.role === 'assistant' && !last.doneAt && !last.error)) s.messages.push({ role: 'assistant', blocks: [], ts: Date.now() });
    live[sessionId] = { thinking: true, since: Date.now() };
    s.updatedAt = Date.now();
    save(s.id);
    if (sessionId === currentId) renderAll(); else renderSidebar();
    return;
  }
  // 有一段输出没收到，这一轮已经结束：按 VM 上的会话记录重建这个对话的显示
  if (ev.type === 'rebuild') { rebuildFromTranscript(s, ev.claudeSessionId); return; }
  if (ev.type === 'settled') {
    settleCard(s, ev);
    save(s.id);
    if (sessionId === currentId) scheduleLiveRender();
    return;
  }
  // 输出 token 的实时计数：只给状态行用，不存盘、不重画
  if (ev.type === 'toks') { const lv = live[sessionId]; if (lv) { lv.tokAll = ev.n; lv.tok = Math.max(0, ev.n - (lv.tokBase || 0)); lv.lastAt = Date.now(); } return; }
  // 思考的文字、正在写的操作：只给画面上的状态用，不存盘
  if (ev.type === 'thinkdelta' || ev.type === 'tooldraft') {
    const lv = live[sessionId];
    if (!lv) return;
    lv.lastAt = Date.now();
    lv.idleShown = false;
    if (ev.type === 'thinkdelta') {
      lv.thinking = true;
      lv.thinkText = ((lv.thinkText || '') + ev.text).slice(-20000);
      const last = s.messages[s.messages.length - 1];
      if (last && last.role === 'assistant') addThought(last, ev.text, false);
    }
    else { endThink(lv); lv.draft = { name: ev.name, chars: ev.chars || 0, hint: ev.hint || '', tail: ev.tail || '' }; }
    if (sessionId === currentId) scheduleLiveRender();
    return;
  }
  if (ev.type === 'forceEnd') { forceEndRun(sessionId, { stopped: true }); return; }
  markDirty(sessionId);
  // 回复过程中也隔一会儿存一次（后台写，不卡）：中途崩溃或断电，已经显示的内容不会整段丢
  if (!saveTimer) { saveWaitFrom = Date.now(); saveTimer = setTimeout(flushSave, 2000); }
  if (live[sessionId]) { live[sessionId].lastAt = Date.now(); live[sessionId].idleShown = false; }
  if (ev.type === 'msgstart' && s.merged && s.merged.length) settleMerged(s, live[sessionId]);
  const msg = s.messages[s.messages.length - 1];
  if (!msg || msg.role !== 'assistant') return;
  const lv = live[sessionId] || {};
  switch (ev.type) {
    case 'init':
      s.started = true;
      if (ev.claudeId) s.claudeId = ev.claudeId;
      // 分支 / 回退出来的：记下来源，用量统计要减掉从来源带过来的累计（见 stats.js）
      if (s.pendingFork) lv.forkFrom = s.pendingFork.from;
      // 服务器上的记录文件这时才有：之前改过名的（文件还不存在、没写进去），以及分支 / 回退出来的
      //（Claude 复制了来源会话的记录，连同来源的名字，不补写的话会被同步回来盖掉本地名字），都把现在的名字写进去
      if (s.titleLocked || s.pendingFork) setTimeout(() => syncTitle(s, false, true), 3000);
      s.pendingFork = null;
      s.lastInit = { mcp: ev.mcp || [], skills: ev.skills || [], plugins: ev.plugins || [], tools: ev.tools || 0, model: ev.model, at: Date.now() };
      // 选了「自动」但 Claude 实际按「默认」跑（比如 Haiku 不支持自动模式）：说一声，免得以为卡住了
      if (ev.permissionMode === 'default' && !s.planMode && typeof side !== 'undefined' && side.permOf(s) === 'auto') toast('当前模型不支持「自动」模式，这一轮按「默认」运行：改文件、运行命令前会先问你', 6000);
      data.ui.lastSkills = ev.skills || [];
      data.ui.lastPlugins = ev.plugins || [];
      // 斜杠命令列表是缓存的：这次启动的 Claude 有缓存里没有的命令（刚装了插件、加了 Skill），后台重新读一次
      if (ev.slashCommands && ev.slashCommands.length) {
        const known = new Set((((data.ui.commands || {})[modelsKey()]) || []).map((c) => c.name));
        if (ev.slashCommands.some((n) => !known.has(n))) loadModels(true, true);
      }
      if (ev.model && lv.model) {
        // 核对：Claude 这一轮实际用的模型，和这个对话选的是不是同一个系列。不是就明说，而且不拿它当「选的那个名字对应的型号」记下来
        const want = typeof familyOf === 'function' ? familyOf((modelInfo(lv.model) || {}).resolved || lv.model) : '';
        const got = typeof familyOf === 'function' ? familyOf(ev.model) : '';
        if (want && got && want !== got) {
          if (lv.warnedModel !== ev.model) { lv.warnedModel = ev.model; toast(`注意：「${s.title}」这一轮实际在用 ${prettyModel(ev.model)}，不是选的 ${modelLabel(lv.model)}`, 9000); }
        } else {
          data.ui.modelIds = data.ui.modelIds || {};
          data.ui.modelIds[lv.model] = ev.model;
          renderModel();
        }
      }
      break;
    case 'thinking':
      addThought(msg, '', true);
      lv.thinking = true;
      lv.thinkAt = Date.now();
      if (lv.thinkText) lv.lastThought = lv.thinkText; // 上一段想完的摘要留着，新的一段还没有文字时先显示它
      lv.thinkText = '';
      break;
    case 'msgstart':
      lv.newText = true;
      break;
    case 'text': {
      endThink(lv);
      lv.thinking = false;
      lv.draft = null;
      const last = msg.blocks[msg.blocks.length - 1];
      // 后台任务结束后 Claude 接着说的话另起一段
      // 新的一条助手消息（比如后台任务结束后 Claude 接着说的话）另起一段
      if (ev.whole || lv.replied || lv.newText) { lv.replied = false; lv.newText = false; msg.blocks.push({ type: 'text', text: ev.text }); }
      else if (last && last.type === 'text') last.text += ev.text;
      else msg.blocks.push({ type: 'text', text: ev.text });
      break;
    }
    case 'tool':
      endThink(lv);
      lv.thinking = false;
      lv.replied = false;
      lv.draft = null;
      if (lv.thinkText) lv.lastThought = lv.thinkText;
      lv.thinkText = '';
      msg.blocks.push({ type: 'tool', id: ev.id, name: ev.name, input: ev.input, status: 'running', startedAt: Date.now() });
      // SendMessage 唤醒之前派出去的子助手：它又在后台跑了
      if (ev.name === 'SendMessage' && ev.input && typeof ev.input.to === 'string') {
        for (const m of s.messages) { const t = (m.tasks || []).find((x) => x.id === ev.input.to); if (t && t.status !== 'running' && !t.userStopped) { t.status = 'running'; t.end = null; t.revived = Date.now(); } }
        if (sessionId === currentId && typeof renderTasksUi === 'function') renderTasksUi();
      }
      break;
    case 'tool_result': {
      const b = msg.blocks.find((x) => x.type === 'tool' && x.id === ev.id);
      if (b) { b.status = ev.isError ? 'err' : 'ok'; b.preview = ev.preview; if (ev.model) b.model = ev.model; }
      // 计划被批准（不论在哪个窗口批的）：Claude 已退出计划模式，这里也退出；打回时结果是报错，留在计划模式
      if (b && b.name === 'ExitPlanMode' && !ev.isError && s.planMode) { s.planMode = false; if (typeof side !== 'undefined') side.renderButtons(); }
      lv.thinking = true;
      // 结果里有授权链接：Claude 多半在等你去浏览器授权
      if (b && !msg.authNotified && authLinks(ev.preview).length && typeof needsAttention === 'function') {
        msg.authNotified = true;
        needsAttention(s, msg, 'auth');
      }
      break;
    }
    case 'result':
      lv.replied = true;
      lv.thinking = false;
      if (s.queue && s.queue.length && s.messages.some((m) => (m.tasks || []).some((t) => t.status === 'running'))) {
        const next = s.queue.shift();
        save();
        setTimeout(() => sendMessage({ text: next.text, files: next.files, sid: s.id }), 300);
      }
      if (ev.isError) msg.error = ev.text || '回复出错了';
      else if (!msg.blocks.some((b) => b.type === 'text') && ev.text) msg.blocks.push({ type: 'text', text: ev.text });
      break;
    case 'stopped':
      msg.stopped = true;
      break;
    case 'notice':
      if (ev.kind === 'gap') msg.gap = true;
      else if (ev.kind === 'quota') msg.quota = true; // rate_limit_event 和 result 的报错可能各报一次，只显示一条
      else msg.omitted = (msg.omitted || 0) + 1;
      break;
    case 'sub': {
      const b = findToolBlockIn(s, ev.parent);
      if (!b) break;
      b.sub = b.sub || [];
      const e = ev.ev;
      if (e.type === 'tool') b.sub.push({ type: 'tool', id: e.id, name: e.name, input: e.input, status: 'running' });
      else if (e.type === 'text') b.sub.push({ type: 'text', text: e.text.slice(0, 4000) });
      else if (e.type === 'tool_result') {
        const x = b.sub.find((y) => y.type === 'tool' && y.id === e.id);
        if (x) { x.status = e.isError ? 'err' : 'ok'; x.preview = e.preview; }
      }
      if (b.sub.length > 300) b.sub.splice(0, b.sub.length - 300);
      break;
    }
    case 'task':
      onTaskEvent(s, msg, ev);
      break;
    case 'ask': {
      // Claude 在等用户选择：挂到对应的「向你提问」工具卡片上
      let b = ev.toolId && findToolBlock(msg.blocks, ev.toolId);
      if (!b) {
        b = { type: 'tool', id: ev.toolId || ev.requestId, name: 'AskUserQuestion', input: { questions: ev.questions }, status: 'running' };
        msg.blocks.push(b);
      }
      b.ask = { requestId: ev.requestId, sid: s.id, questions: ev.questions, state: 'pending', answers: null };
      lv.thinking = false;
      if (sessionId !== currentId) toast(`「${s.title}」里 Claude 在等你做选择`, 5000);
      if (typeof needsAttention === 'function') needsAttention(s, msg, 'ask', (ev.questions || []).map((q) => q.question).filter(Boolean).join('\n'));
      break;
    }
    case 'perm': {
      // 默认 / 自动模式：这一步要你允许才做，挂到对应的工具卡片下面
      let b = ev.toolId && findToolBlock(msg.blocks, ev.toolId);
      if (!b) {
        b = { type: 'tool', id: ev.toolId || ev.requestId, name: ev.name, input: ev.input, status: 'running', startedAt: Date.now() };
        msg.blocks.push(b);
      }
      b.perm = { requestId: ev.requestId, sid: s.id, reason: ev.reason || '', state: 'pending' };
      lv.thinking = false;
      lv.draft = null;
      if (sessionId !== currentId) toast(`「${s.title}」有一步操作等你允许`, 5000);
      if (typeof needsAttention === 'function') {
        const [, label, sum] = TOOL_LABELS[ev.name] || mcpLabel(ev.name) || ['', ev.name, () => ''];
        let sub = '';
        try { sub = String(sum(ev.input || {}) || ''); } catch (_) {}
        needsAttention(s, msg, 'perm', `${label}${sub ? '：' + sub : ''}`.slice(0, 200));
      }
      break;
    }
    case 'plan': {
      // 计划模式：方案写好了，挂到 ExitPlanMode 工具卡片上等你批准
      let b = ev.toolId && findToolBlock(msg.blocks, ev.toolId);
      if (!b) {
        b = { type: 'tool', id: ev.toolId || ev.requestId, name: 'ExitPlanMode', input: { plan: ev.plan }, status: 'running' };
        msg.blocks.push(b);
      }
      b.plan = { requestId: ev.requestId, sid: s.id, text: ev.plan, state: 'pending' };
      lv.thinking = false;
      if (sessionId !== currentId) toast(`「${s.title}」的计划写好了，等你批准`, 5000);
      if (typeof needsAttention === 'function') needsAttention(s, msg, 'plan', String(ev.plan || '').slice(0, 200));
      break;
    }
    case 'files':
      msg.outputs = ev.files;
      if (typeof dock !== 'undefined') dock.refreshAll(); // 这一轮改过的文件如果正开着预览，换成新内容
      break;
    case 'status':
      if (ev.status === 'compacting' && lv.status !== 'compacting') {
        lv.compactAt = Date.now();
        lv.compactCtx = s.usage ? s.usage.context : 0;
      }
      lv.status = ev.status;
      break;
    case 'compacted':
      msg.blocks.push({ type: 'text', text: '已压缩上下文：之前的对话已经总结成一份摘要，后面接着聊不受影响，占用的上下文会明显下降。' });
      s.usage = null;
      if (sessionId === currentId) renderMeter();
      break;
    case 'anchor':
      // 记下定位点属于哪个服务器会话：回退/分支时从那个会话出发，不依赖分支后消息编号是否保留
      msg.anchor = ev.uuid;
      msg.anchorSid = s.claudeId || s.id;
      break;
    case 'tokens':
      if (typeof recordTokens === 'function') { recordTokens(s, ev, lv); save(); }
      break;
    case 'usage':
      s.usage = { context: ev.context, window: ev.window };
      msg.cost = ev.cost;
      if (sessionId === currentId) renderMeter();
      break;
    case 'error':
      msg.error = ev.message;
      if (ev.sessionExists) s.started = true;
      if (ev.sessionMissing) s.started = false;
      break;
    case 'end':
      msg.doneAt = Date.now();
      const settle = (list) => list.forEach((b) => {
        if (b.type !== 'tool') return;
        if (b.status === 'running') b.status = msg.stopped ? 'err' : 'ok';
        if (b.sub) settle(b.sub);
      });
      settle(msg.blocks);
      msg.blocks.forEach((b) => { if (b.ask && b.ask.state === 'pending') b.ask.state = 'expired'; if (b.plan && b.plan.state === 'pending') b.plan.state = 'expired'; if (b.perm && b.perm.state === 'pending') b.perm.state = 'expired'; });
      if (typeof side !== 'undefined') side.runEnded(s, msg);
      // 完成标记和系统通知（自己点了停止的不算）
      if (!msg.stopped && typeof runFinished === 'function') runFinished(s, msg);
      // 这一轮结束时还没报告结束的后台任务：随这一轮一起结束了
      s.messages.forEach((x) => (x.tasks || []).forEach((t) => { if (t.status === 'running') { t.status = msg.stopped ? 'stopped' : 'ended'; t.end = Date.now(); } }));
      if (s.merged && s.merged.length) {
        // 这一轮结束了还没看到 Claude 读到它（比如那段输出丢在缺口里）：session.send 已经成功，中转端的会话收下了，
        // 不再重发（以前是转为排队再发一次，会重复）。落到对话里，Claude 没读到的话会自己开新的一轮处理它
        for (const q of s.merged) s.messages.push({ role: 'user', text: q.text, merged: true, files: q.files || [], ts: q.ts });
        s.merged = [];
      }
      delete live[sessionId];
      s.updatedAt = Date.now();
      save();
      renderSidebar();
      if (sessionId === currentId) { renderComposerState(); refreshUserActs(s); }
      // 第一轮结束后让 Haiku 起个标题（用户自己改过名的不动；从服务器导入的沿用 Claude 起的标题）
      if (!s.titleSet && !s.titleLocked && !s.imported && !msg.error && s.messages.length >= 2 && !(s.messages[0].text || '').startsWith('/')) {
        s.titleSet = true;
        const reply = msgText(msg);
        if (reply) api.makeTitle({ user: s.messages[0].text || '', reply }).then((r) => {
          if (!r.ok || s.titleLocked) return;
          s.title = r.title;
          save();
          syncTitle(s, true);
          renderSidebar();
          if (s.id === currentId) renderTitle();
        });
      }
      // 有排队的消息：接着发下一条
      if (s.queue && s.queue.length) {
        const next = s.queue.shift();
        save();
        setTimeout(() => sendMessage({ text: next.text, files: next.files, sid: s.id }), 300);
      }
      break;
  }
  if (sessionId === currentId) {
    scheduleLiveRender();
    if (ev.type === 'task' || ev.type === 'end' || ev.type === 'result') renderTasksUi();
  }
}

// 事件处理中途出了错也要保证「这一轮结束」一定生效：否则这个对话会一直停在「思考中」，停不掉也删不掉
function onRunEvent(p) {
  try {
    onRunEventInner(p);
  } catch (e) {
    console.error('处理回复事件出错', e);
    if (p && p.ev && p.ev.type === 'end') { finishLiveFallback(p.sessionId); if (typeof noteServerState === 'function') { const fs = findSession(p.sessionId); if (fs) delete fs._noSync; setTimeout(() => noteServerState(p.sessionId), 600); setTimeout(() => noteServerState(p.sessionId), 4500); } }
  }
}
function finishLiveFallback(sid) {
  delete live[sid];
  try { save(); renderSidebar(); if (sid === currentId) { renderComposerState(); renderAll(); } } catch (_) {}
}
api.onEvent(onRunEvent);

// 强制结束这一轮回复（主进程那边已经没有它了，或者停止后一直没有收尾）：走和正常结束一样的流程，保证状态、侧栏、输入框都恢复
// how = { stopped: true } 自己点了停止；{ error: '原因' } 中断了
function forceEndRun(sid, how) {
  if (!live[sid]) return;
  const s = findSession(sid);
  if (!s) { delete live[sid]; return; }
  if (how && how.error) onRunEvent({ sessionId: sid, ev: { type: 'error', message: how.error } });
  else onRunEvent({ sessionId: sid, ev: { type: 'stopped' } });
  onRunEvent({ sessionId: sid, ev: { type: 'end' } });
  if (live[sid]) finishLiveFallback(sid); // 最后一条不是 Claude 的回复等特殊情况，上面没处理到
}
// 点停止：先请主进程停；它那边没有这一轮了会通知强制收尾（forceEnd 事件）；再没动静就在这里强制结束。
// 停止请求回了失败（含超时）：停止没成，不收尾，停止按钮留着可以再点（p1c 审查意见 R7）。
// 兜底计时从停止请求成功之后才开始，免得请求还没回音界面就先收尾、之后又提示「可以再点一次」（第 2 轮 F2）。返回停止请求是否成功
async function stopRun(sid) {
  if (!sid) return false;
  const run = live[sid];
  const r = await api.stop(sid);
  // 没成时主进程按原因给出提示（p2-manager 决策 17）；stopped 为 true 是中断已成、只有后台任务没停掉：照已停止收尾
  const partial = r && r.ok === false && r.stopped === true;
  if (r && r.ok === false) {
    if (run && live[sid] === run) toast(partial ? r.message : `${r.message || '停止没有完成'}，可以再点一次停止`, 6000);
    if (!partial) return false;
  }
  setTimeout(() => { if (run && live[sid] === run) forceEndRun(sid, { stopped: true }); }, 12000);
  return !partial;
}

// 核对「思考中」的对话是不是真的还在跑：主进程那边已经没有它（连接断了、电脑睡眠醒来、程序卡过）就强制结束，
// 不然会一直显示「思考中」，几十小时都停不下来、也删不掉
async function reconcileLive() {
  const ids = Object.keys(live);
  if (!ids.length) return;
  let alive;
  try { alive = new Set(await api.alive()); } catch (_) { return; }
  const now = Date.now();
  for (const sid of ids) {
    const lv = live[sid];
    if (!lv || alive.has(sid)) continue;
    if (now - (lv.since || lv.lastAt || now) < 150000) continue; // 刚发出去，可能还在连接服务器
    forceEndRun(sid, { error: '这一轮回复中断了（和服务器的连接断开，或程序一直没有响应）。可以重新发送。' });
  }
}
setInterval(reconcileLive, 30000);
api.onWake(() => setTimeout(reconcileLive, 5000));
window.addEventListener('focus', () => setTimeout(reconcileLive, 500));

// 在整个对话里找（后台助手可能是之前那条回复派出的），新的在前
function findToolBlockIn(s, id) {
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.role !== 'assistant') continue;
    const b = findToolBlock(m.blocks, id);
    if (b) return b;
  }
  return null;
}

// 在工具调用（含子助手内部的调用）里找编号为 id 的那一个
function findToolBlock(list, id) {
  for (const b of list || []) {
    if (b.type !== 'tool') continue;
    if (b.id === id) return b;
    const x = findToolBlock(b.sub, id);
    if (x) return x;
  }
  return null;
}

// ---------- 输入框 ----------
// ---------- 选中对话里的一段文字 → 浮出「引用回复」：把选中的内容按引用格式放进输入框 ----------
const quotePop = el('button', 'quote-pop hidden', `${icon('quote')}<span>引用回复</span>`);
document.body.appendChild(quotePop);
quotePop.addEventListener('mousedown', (e) => e.preventDefault()); // 别把选区点没了
function hideQuotePop() { quotePop.classList.add('hidden'); }
function selectedInMessages() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const r = sel.getRangeAt(0);
  const node = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
  if (!node || !node.closest('#messages') || node.closest('input, textarea, .tool, .live-st')) return null;
  return { text, rect: r.getBoundingClientRect() };
}
document.addEventListener('mouseup', (ev) => {
  const mx = ev.clientX, my = ev.clientY;
  setTimeout(() => {
    const s = selectedInMessages();
    if (!s) return hideQuotePop();
    quotePop._text = s.text; // 出现时就记下，点的那一刻选区可能已经没了
    quotePop.classList.remove('hidden');
    const w = quotePop.offsetWidth, h = quotePop.offsetHeight;
    // 贴着松开鼠标的位置（右下方），不用跑到选区中间去点；放不下就挪到光标上方
    const left = Math.min(window.innerWidth - w - 8, Math.max(8, mx + 6));
    const top = my + 16 + h > window.innerHeight - 8 ? my - h - 14 : my + 16;
    quotePop.style.left = Math.round(left) + 'px';
    quotePop.style.top = Math.round(Math.max(8, top)) + 'px';
  }, 0);
});
document.addEventListener('selectionchange', () => { if (!selectedInMessages()) hideQuotePop(); });
document.addEventListener('scroll', hideQuotePop, true);
quotePop.onclick = () => {
  const text = quotePop._text;
  hideQuotePop();
  if (!text) return;
  const input = $('#input');
  // 已经写了的文字固定在引用上面，引用后面接着在主输入框里写：看到的先后就是发出去的先后
  if (input.value.trim()) { composerSegs.push({ k: 't', text: input.value.trim() }); input.value = ''; autoGrow(); }
  if (!composerSegs.some((x) => x.k === 'q' && x.text === text)) composerSegs.push({ k: 'q', text });
  renderSegs();
  window.getSelection().removeAllRanges();
  input.focus();
};

function renderSegs() {
  const box = $('#quotes');
  box.innerHTML = '';
  const grow = (t) => { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 200) + 'px'; };
  composerSegs.forEach((seg) => {
    if (seg.k === 't') {
      const t = el('textarea', 'seg-text');
      t.rows = 1;
      t.value = seg.text;
      t.spellcheck = false;
      t.oninput = () => { seg.text = t.value; grow(t); renderSendStop(); };
      t.onblur = () => { if (!t.value.trim()) { composerSegs = composerSegs.filter((x) => x !== seg); renderSegs(); } };
      t.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); } };
      box.appendChild(t);
      requestAnimationFrame(() => grow(t));
      return;
    }
    const c = el('div', 'q-card q-pending', `${icon('quote')}<div class="q-body"><div class="q-text"></div></div>`);
    c.querySelector('.q-text').textContent = seg.text;
    c.title = '点击展开 / 收起';
    c.onclick = (e) => { if (!e.target.closest('.x')) c.classList.toggle('open'); };
    const x = el('button', 'x', icon('close'));
    x.title = '移除这条引用';
    x.onclick = (e) => { e.stopPropagation(); composerSegs = composerSegs.filter((v) => v !== seg); renderSegs(); };
    c.appendChild(x);
    box.appendChild(c);
  });
  if (typeof renderSendStop === 'function') renderSendStop();
  if (typeof fitComposerBar === 'function') fitComposerBar();
  const cb = $('#composer-body');
  if (cb) cb.scrollTop = cb.scrollHeight; // 新加的引用 / 接着写的输入框在最下面，滚到那里
}
// 引用按「> 」格式写，和以前发出去的消息格式一样（历史、手机端都认）
function composerText(tail) {
  const parts = composerSegs.map((x) => (x.k === 'q' ? QUOTE_MARK + x.text.split('\n').map((l) => '> ' + l).join('\n') : x.text.trim())).filter(Boolean);
  if (tail) parts.push(tail);
  return parts.join('\n\n');
}
// 主输入框是空的时候按退格：删掉紧挨着它上面的那张引用卡片
$('#input').addEventListener('keydown', (e) => {
  if (e.key !== 'Backspace' || e.isComposing || $('#input').value || !composerSegs.length) return;
  const last = composerSegs[composerSegs.length - 1];
  if (last.k !== 'q') return;
  e.preventDefault();
  composerSegs.pop();
  renderSegs();
});

function autoGrow() {
  const t = $('#input');
  // 输入框自己一直长到放下全部文字，太高了由外面的 .composer-body 滚动（像别的软件写长文本那样）；在末尾打字时跟着滚到底
  t.style.height = 'auto';
  t.style.height = t.scrollHeight + 'px';
  const body = $('#composer-body');
  if (body && document.activeElement === t && t.selectionEnd === t.value.length) body.scrollTop = body.scrollHeight;
}

// 底栏放不下就一级级收起文字（见 style.css 的 .composer.c1～c4）；宽度变了、里面的文字变了都重新量
function fitComposerBar() {
  const c = $('#composer');
  const b = c.querySelector('.composer-bar');
  // 量的时候先关掉「自己缩」的保险，否则模型名、上下文被压扁了也量不出溢出，文字就不会按顺序收起
  c.classList.remove('c1', 'c2', 'c3', 'c4');
  c.classList.add('measuring');
  for (const k of ['c1', 'c2', 'c3', 'c4']) {
    if (b.scrollWidth <= b.clientWidth) break;
    c.classList.add(k);
  }
  c.classList.remove('measuring');
}
new ResizeObserver(() => { fitComposerBar(); autoGrow(); }).observe($('#composer'));
new MutationObserver(fitComposerBar).observe($('#composer').querySelector('.composer-bar'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });

$('#input').addEventListener('input', () => { autoGrow(); renderSendStop(); });
$('#input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendMessage();
  }
});
$('#btn-send').onclick = () => sendMessage(); // 不能直接把点击事件当参数传进去（payload 是排队消息出队时用的）
$('#btn-stop').onclick = () => currentId && stopRun(currentId);
$('#btn-attach').onclick = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  showMenu([
    { text: '上传文件', icon: 'file', testid: 'composer-attach-file', onClick: async () => addFiles(await api.pickFiles()) },
    { text: '上传文件夹', icon: 'folder', onClick: async () => addFiles(await api.pickFiles('dir')) },
  ], { clientX: r.left, above: r.top });
};

// 粘贴 / 拖进来的东西变成本地路径：
//   有路径的（从访达复制、拖进来的文件）直接用；
//   没有路径的（截图、网页 / 微信 / 飞书里的图片）先存成临时文件。
//   只给了文件链接（text/uri-list）的不认：那是渲染层能自己造的数据，不能当成用户选中的文件（p1c 13.0 的 S2）
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/tiff': 'tiff', 'image/bmp': 'bmp', 'application/pdf': 'pdf', 'text/plain': 'txt' };
async function filesToPaths(fileList) {
  const out = [];
  let n = 0;
  for (const f of [...(fileList || [])]) {
    const p = api.pathForFile(f);
    if (p) { out.push(p); continue; }
    if (!f.size) continue;
    n++;
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
    const name = f.name && f.name !== 'image.png' ? f.name : `粘贴的${/^image\//.test(f.type) ? '图片' : '文件'}-${stamp}${n > 1 ? '-' + n : ''}.${EXT[f.type] || (f.name && f.name.split('.').pop()) || 'bin'}`;
    const r = await api.saveTemp(name, new Uint8Array(await f.arrayBuffer()));
    if (r.ok) out.push(r.path); else toast(`${name}：${r.message}`, 4000);
  }
  return out;
}

$('#input').addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData && e.clipboardData.files || [])];
  if (!files.length) return; // 纯文字照常粘贴
  e.preventDefault();
  const paths = await filesToPaths(files);
  if (paths.length) addFiles(paths);
  else toast('剪贴板里的内容读不出来，可以先存成文件再拖进来');
});

// 整个窗口都可以拖入文件
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  $('#drop').classList.remove('hidden');
  $('#composer').classList.add('dragover');
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) {
    $('#drop').classList.add('hidden');
    $('#composer').classList.remove('dragover');
  }
});
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('#drop').classList.add('hidden');
  $('#composer').classList.remove('dragover');
  const dropped = await filesToPaths(e.dataTransfer.files);
  if (!dropped.length) return toast('拖进来的东西读不到文件内容（有的软件只给预览），可以先存到电脑上再拖进来', 5000);
  if (document.body.dataset.view === 'files') return fm.upload(dropped);
  if (e.target.closest && e.target.closest('#filepane') && filePane.open) return filePane.browser.upload(dropped);
  addFiles(dropped);
  $('#input').focus();
});

// ---------- 弹窗 ----------
function modal({ title, body, buttons, wide, locked, fit }) {
  return new Promise((resolve) => {
    const ov = el('div', 'overlay');
    const m = el('div', 'modal' + (wide ? ' wide' : '') + (wide === 'xl' ? ' xl' : '') + (fit ? ' fit' : ''));
    const head = el('div', 'modal-head', `<h2>${esc(title)}</h2>`);
    const x = el('button', 'icon-btn', icon('close'));
    head.appendChild(x);
    const bd = el('div', 'modal-body');
    if (typeof body === 'string') bd.innerHTML = body; else if (body) bd.appendChild(body);
    const foot = el('div', 'modal-foot');
    const close = (v) => { ov.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    // 别的地方要关掉这个弹窗时用 closeModal()：走正常的关闭流程（直接删掉元素的话，
    // 设置页借走的「MCP」页面就还不回去了，键盘监听也会留着）
    ov._close = close;
    x.onclick = () => close(null);
    if (locked) x.style.display = 'none'; // 必须点下面的按钮才关：给一定要让人看到的提示用
    for (const b of buttons || []) {
      if (b.left) { foot.appendChild(b.left); continue; }
      const btn = el('button', 'btn ' + (b.cls || ''), esc(b.text));
      if (b.testid) btn.dataset.testid = b.testid;
      btn.onclick = async () => {
        const v = b.onClick ? await b.onClick() : b.value;
        if (v !== undefined) close(v);
      };
      foot.appendChild(btn);
    }
    const onKey = (e) => {
      // 叠着几层弹窗时（设置页上点开的详情、确认框）只处理最上面那一层
      if ([...document.querySelectorAll('#modal-root .overlay')].pop() !== ov) return;
      if (e.key === 'Escape' && !locked) close(null);
      if (e.key === 'Enter' && !e.isComposing && e.target.tagName === 'INPUT') {
        const primary = foot.querySelector('.btn.primary, .btn.danger');
        if (primary) primary.click();
      }
    };
    document.addEventListener('keydown', onKey);
    ov.onmousedown = (e) => { if (e.target === ov && !locked) close(null); };
    m.append(head, bd, foot);
    ov.appendChild(m);
    $('#modal-root').appendChild(ov);
    const first = m.querySelector('input');
    if (first) { first.focus(); first.select(); }
  });
}

// 关掉弹窗（el 是弹窗里的某个元素；不传就关最上面那个）
function closeModal(el) {
  const ov = (el && el.closest && el.closest('.overlay')) || [...document.querySelectorAll('#modal-root .overlay')].pop();
  if (!ov) return;
  if (ov._close) ov._close(null); else ov.remove();
}

function promptModal(title, label, value) {
  const body = el('div', 'field', `<label>${esc(label)}</label><input value="${esc(value || '')}" maxlength="60" />`);
  return modal({
    title,
    body,
    buttons: [
      { text: '取消', value: null },
      { text: '确定', cls: 'primary', onClick: () => body.querySelector('input').value },
    ],
  });
}

function confirmModal(title, text, okText, okTestId) {
  return modal({
    title,
    body: `<p style="margin:4px 0 8px">${esc(text)}</p>`,
    buttons: [
      { text: '取消', value: false },
      { text: okText || '确定', cls: 'danger', value: true, testid: okTestId },
    ],
  }).then((v) => !!v);
}

// 改密码（p2-manager 决策 17）：两次新密码不一致由主进程在本地挡下、不发请求；密码只在点确定时交给主进程，不留在页面里
function changePasswordModal() {
  const body = el('div');
  body.dataset.testid = 'password-dialog';
  body.innerHTML = `
    <div class="field"><label>原密码</label><input type="password" data-testid="password-old" autocomplete="off" /></div>
    <div class="field"><label>新密码</label><input type="password" data-testid="password-new" autocomplete="off" /><div class="help">至少 8 位</div></div>
    <div class="field"><label>确认新密码</label><input type="password" data-testid="password-confirm" autocomplete="off" /></div>
    <div class="login-error hidden" data-testid="password-error" role="alert"></div>`;
  const input = (id) => body.querySelector(`[data-testid="${id}"]`);
  const err = input('password-error');
  let busy = false;
  return modal({
    title: '改密码',
    body,
    buttons: [
      { text: '取消', value: null, testid: 'password-cancel' },
      {
        text: '确定',
        cls: 'primary',
        testid: 'password-submit',
        onClick: async () => {
          if (busy) return undefined;
          busy = true;
          try {
            const r = await api.authChangePassword(input('password-old').value, input('password-new').value, input('password-confirm').value);
            if (!r.ok) {
              err.textContent = r.error;
              err.classList.remove('hidden');
              return undefined;
            }
            for (const id of ['password-old', 'password-new', 'password-confirm']) input(id).value = '';
            toast('密码已修改');
            return true;
          } finally {
            busy = false;
          }
        },
      },
    ],
  });
}

// ---------- 设置 ----------
const PERM_DEFAULTS = [['auto', '自动', '自动：Claude 自己判断，拿不准才问你'], ['manual', '默认', '默认：改文件、运行命令前都先问你'], ['bypass', '危险', '危险：全部放行，什么都不问']];
const SETTINGS_NAV = [
  ['设置', [['general', '常规', 'gear', ''], ['theme', '主题', 'spark', '主题 外观 颜色 配色 雾灰 默认 对话列表 按时间 分组'], ['notify', '通知', 'bell', '通知 系统通知 回复完成 出错 完成提醒']]],
  // skills、mcp、plugins 三页共用一个面板（caps.js 的 capsView），按页切换它显示的内容
  ['自定义', [['skills', 'Skill', 'spark', 'Skill 技能'], ['mcp', 'MCP 服务器', 'plug', 'MCP 服务器 环境变量 请求头'], ['plugins', 'Claude 插件', 'puzzle', '插件 Claude Code 插件']]],
  ['用量', [['stats', '用量统计', 'chart', '用量 统计 token 金额 模型 对话']]],
];
const HAPTIC_LEVELS = { 1: 'light', 2: 'medium', 3: 'strong' };
async function openSettings(tab) {
  // 按钮直接绑定时传进来的是点击事件，不是标签名：一律从「常规」开始
  // 'caps'：打开 Skill、MCP、插件里上次看的那一页
  const CAPS_PAGE = { skill: 'skills', mcp: 'mcp', plugin: 'plugins' };
  if (tab === 'caps') tab = CAPS_PAGE[capsView.tab] || 'mcp';
  if (typeof tab !== 'string' || !['general', 'theme', 'skills', 'mcp', 'plugins', 'notify', 'stats'].includes(tab)) tab = 'general';
  if (document.querySelector('.overlay .st-wrap')) return;
  const s = data.settings;
  const body = el('div');
  body.innerHTML = `
    <div class="st-about"><div><b>DeepSea</b><span id="st-ver"></span></div></div>
    <div class="st-row"><div class="st-rt"><b>登录密码</b><span>改密码后，别的电脑上的登录会失效，要用新密码重新登录</span></div>
      <button class="btn" id="st-password" data-testid="password-open">改密码</button></div>
    <div class="st-row"><div class="st-rt"><b>关闭窗口后在后台继续运行</b><span>点窗口的关闭按钮只是收起来，回复和后台任务照常进行；${api.platform === 'darwin' ? '点程序坞图标打开，⌘Q 退出' : '点屏幕右下角托盘里的图标打开，右键托盘图标退出'}。关掉后，点关闭就直接退出软件</span></div><label class="st-sw"><input type="checkbox" id="st-closebg" ${s.closeToBg === false ? '' : 'checked'} /></label></div>
    <div class="st-row"><div class="st-rt"><b>新对话默认权限模式</b><span id="st-perm-desc"></span></div>
      <select id="st-perm">${PERM_DEFAULTS.map(([k, t]) => `<option value="${k}"${(['auto', 'manual', 'bypass'].includes(s.defaultPermMode) ? s.defaultPermMode : 'auto') === k ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
    <div class="st-row"><div class="st-rt"><b>新对话默认模型</b><span>打开新对话时先用这个模型；对话里随时可以单独改，不影响这里</span></div>
      <button class="btn st-modelbtn" id="st-model"></button></div>
    <div class="st-row"><div class="st-rt"><b>指定子代理使用的模型</b><span>打开后，Claude 分派子代理时会被自动要求必须用右边选的模型；关闭时由 Claude 自己决定</span></div>
      <div class="st-ctl"><button class="btn st-modelbtn" id="st-submodel"></button><label class="st-sw"><input type="checkbox" id="st-subon" ${s.subagentModelOn ? 'checked' : ''} /></label></div></div>
    <div class="st-sec">VM</div>
    <div class="field"><label>VM 上的工作文件夹</label><input id="st-wd" value="${esc(s.workdir)}" />
      <div class="help">上传的文件会放在这里面的 uploads 文件夹</div>
    </div>
    <div class="field"><label>给 Claude 的额外说明</label><textarea id="st-prompt" data-testid="settings-append-system-prompt" rows="4">${esc(s.appendPrompt || '')}</textarea>
      <div class="help" data-testid="settings-append-system-prompt-hint">只对新对话生效：新建的对话会附带这段话（比如让它用什么语气、文件放哪里），已有的对话继续用开始时的那一份</div>
    </div>`;
  const read = async () => ({
    workdir: body.querySelector('#st-wd').value.trim() || '~/workspace',
    haptics: body.querySelector('#st-haptic') ? body.querySelector('#st-haptic').value !== '0' : s.haptics !== false,
    hapticLevel: body.querySelector('#st-haptic') && body.querySelector('#st-haptic').value !== '0' ? HAPTIC_LEVELS[body.querySelector('#st-haptic').value] : s.hapticLevel || 'strong',
    appendPrompt: body.querySelector('#st-prompt').value,
  });
  api.appVersion().then((v) => { body.querySelector('#st-ver').textContent = '当前版本 ' + v; });
  body.querySelector('#st-password').onclick = () => changePasswordModal();
  body.querySelectorAll('.reveal').forEach((b) => (b.onclick = () => b.previousElementSibling.classList.toggle('secret')));
  const hl = body.querySelector('#st-haptic');
  if (hl) {
    // 拖到哪一档马上按这一档震一下试试（手指要放在触控板上）；进度条颜色跟着走
    const paint = () => { hl.style.setProperty('--p', (hl.value / 3) * 100 + '%'); body.querySelectorAll('.hp-marks span').forEach((x, i) => x.classList.toggle('on', String(i) === hl.value)); };
    paint();
    hl.oninput = () => { paint(); if (hl.value !== '0') api.haptic(HAPTIC_LEVELS[hl.value]); };
  }
  const perm = body.querySelector('#st-perm');
  const permDesc = () => { body.querySelector('#st-perm-desc').textContent = PERM_DEFAULTS.find((x) => x[0] === perm.value)[2]; };
  permDesc();
  perm.onchange = () => { data.settings.defaultPermMode = perm.value; permDesc(); save(); };
  // 默认模型 / 子代理模型：和输入框旁边是同一个选择器（选系列、展开其他版本、勾 1M 上下文）
  const modelText = (v) => modelLabel(v || defaultModel());
  const fillModels = () => {
    const mb = body.querySelector('#st-model');
    const sb = body.querySelector('#st-submodel');
    mb.innerHTML = `<span>${esc(modelText(s.model))}</span>${icon('chevDown')}`;
    sb.innerHTML = `<span>${esc(modelText(s.subagentModel))}</span>${icon('chevDown')}`;
    sb.disabled = !s.subagentModelOn;
  };
  fillModels();
  if (!modelList()) loadModels(true, true).then(() => { if (body.isConnected) fillModels(); });
  body.querySelector('#st-model').onclick = (e) => modelPicker.toggle(e.currentTarget, {
    cur: () => s.model || defaultModel(),
    set: (id) => {
      s.model = id === 'default' ? '' : id;
      if (s.effort && !effortLevels(s.model || defaultModel()).includes(s.effort)) s.effort = '';
      save(); renderModel(); fillModels();
    },
    effort: false,
    align: 'right',
  });
  body.querySelector('#st-submodel').onclick = (e) => modelPicker.toggle(e.currentTarget, {
    cur: () => s.subagentModel || defaultModel(),
    set: (id) => { s.subagentModel = id === 'default' ? '' : id; save(); fillModels(); },
    effort: false,
    align: 'right',
  });
  body.querySelector('#st-subon').onchange = (e) => {
    s.subagentModelOn = e.target.checked;
    body.querySelector('#st-submodel').disabled = !e.target.checked;
    save();
  };
  const cbg = body.querySelector('#st-closebg');
  cbg.onchange = () => { data.settings.closeToBg = cbg.checked; api.closeToBg(cbg.checked); save(); };
  // 「测试连接」随 SSH 连接设置一起删掉（决策 11，p1c 审查意见 R3）：连接状态看侧栏的 #conn-status
  // 分页：MCP 与 Skill、预览插件两页直接借用原来的页面，关闭时还回去
  const wrap = el('div', 'st-wrap');
  const tabs = el('nav', 'st-nav st-tabs', `<div class="st-search">${icon('search')}<input id="st-q" placeholder="搜索" spellcheck="false" /></div>`
    + SETTINGS_NAV.map(([g, items]) => `<div class="st-group"><div class="st-glabel">${g}</div>${items.map(([t, name, ico]) => `<button data-t="${t}" data-testid="settings-tab" data-name="${t}">${icon(ico)}<span>${esc(name)}</span></button>`).join('')}</div>`).join('')
    + '<div class="st-nohit" hidden>没有找到</div>');
  const main = el('div', 'st-main');
  const scroll = el('div', 'st-scroll');
  main.appendChild(scroll);
  const titled = (name, cls) => {
    const p = el('div', 'st-pane');
    p.appendChild(el('h2', 'st-h', esc(name)));
    const inner = el('div', cls || '');
    p.appendChild(inner);
    return [p, inner];
  };
  const [paneG] = titled('常规');
  const paneC = el('div', 'st-pane');
  const [paneSo, paneS] = titled('用量统计', 'sx-pane');
  paneSo.dataset.testid = 'stats-page';
  const [paneNo, paneN] = titled('通知', 'nt-pane');
  const [paneTo, paneT] = titled('主题');
  if (typeof newUi !== 'undefined') newUi.themePane(paneT);
  paneG.appendChild(body);
  const capsEl = $('#view-caps');
  const homeOf = capsEl.parentNode;
  paneC.appendChild(capsEl);
  capsEl.classList.add('embedded');
  const panes = { general: paneG, theme: paneTo, skills: paneC, mcp: paneC, plugins: paneC, notify: paneNo, stats: paneSo };
  const CAPS_TAB = { skills: 'skill', mcp: 'mcp', plugins: 'plugin' };
  scroll.append(paneG, paneTo, paneC, paneNo, paneSo);
  wrap.append(tabs, main);
  let cur = '';
  const showTab = (t) => {
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    for (const k in panes) panes[k].hidden = panes[k] !== panes[t];
    if (t !== cur) scroll.scrollTop = 0;
    cur = t;
    // 「保存」按钮只管常规页
    const m = wrap.closest('.modal');
    if (m) m.classList.toggle('no-foot', t !== 'general');
    if (t === 'theme' && typeof newUi !== 'undefined') newUi.themePane(paneT);
    if (CAPS_TAB[t]) { capsView.tab = CAPS_TAB[t]; capsView.open(); }
    if (t === 'stats') statsView.open(paneS);
    if (t === 'notify') notifyView.open(paneN);
  };
  tabs.querySelectorAll('button').forEach((b) => (b.onclick = () => showTab(b.dataset.t)));
  // 搜索：按各页文字过滤左侧导航，并滚到当前页第一处匹配
  const q = tabs.querySelector('#st-q');
  const hints = Object.fromEntries(SETTINGS_NAV.flatMap(([, items]) => items.map(([t, name, , kw]) => [t, name + ' ' + kw])));
  const firstHit = (root, k) => {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) if (n.nodeValue.toLowerCase().includes(k) && n.parentElement.getClientRects().length) return n.parentElement;
    return null;
  };
  const runSearch = () => {
    const k = q.value.trim().toLowerCase();
    const hit = [];
    tabs.querySelectorAll('button[data-t]').forEach((b) => {
      const t = b.dataset.t;
      const ok = !k || (hints[t] + ' ' + panes[t].textContent).toLowerCase().includes(k);
      b.hidden = !ok;
      if (ok) hit.push(t);
    });
    tabs.querySelectorAll('.st-group').forEach((g) => { g.hidden = !g.querySelector('button[data-t]:not([hidden])'); });
    tabs.querySelector('.st-nohit').hidden = hit.length > 0;
    if (!k || !hit.length) return;
    if (!hit.includes(cur)) showTab(hit[0]);
    const n = firstHit(panes[cur], k);
    if (n) scroll.scrollTop += n.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 60;
  };
  q.addEventListener('input', (e) => { if (!e.isComposing) runSearch(); });
  q.addEventListener('compositionend', runSearch);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.stopPropagation(); });
  setTimeout(() => showTab(tab), 0);
  const pending = modal({
    title: '设置',
    body: wrap,
    wide: 'xl',
    buttons: [
      { text: '保存', cls: 'primary', onClick: () => read() },
    ],
  });
  const md = wrap.closest('.modal');
  md.classList.add('st-modal');
  md.dataset.testid = 'settings-page';
  md.querySelector('.modal-head .icon-btn').dataset.testid = 'settings-close';
  main.appendChild(md.querySelector('.modal-foot'));
  // 关掉设置页（右上角、Esc、点外面）也保存：和这一页上其他马上生效的开关一致
  const v = (await pending) || (await read());
  capsEl.classList.remove('embedded');
  homeOf.appendChild(capsEl);
  if (v) {
    data.settings = { ...data.settings, ...v };
    syncServerFromSettings();
    save();
    toast('设置已保存');
  }
  await api.applySettings(data.settings);
  api.connect();
}

async function downloadFile(remotePath) {
  const r = await api.download(remotePath);
  if (r.ok) toast('已下载到 ' + r.localPath, 3500);
  else if (!r.canceled) toast('下载失败：' + r.message, 4000);
}


// ---------- 连接状态 ----------
// 状态来自 agent-remote（connecting、connected、reconnecting、agent_offline、auth_failed、closed），message 是对应的文字；
// 样式沿用原来的四种：connected、connecting、disconnected、error
const STATE_CLASS = { connected: 'connected', connecting: 'connecting', reconnecting: 'connecting', closed: 'disconnected', agent_offline: 'error', auth_failed: 'error' };
// 登录或重连后连上 VM 时取一次工作文件夹等信息；启动流程（读本机数据）走完之前先记着，走完再取。
// 退出登录后清掉，下次登录再取
let vmState = '';
let appStarted = false;
let vmInfoLoaded = false;
function vmReady() {
  if (!appStarted || vmState !== 'connected' || vmInfoLoaded) return;
  vmInfoLoaded = true;
  refreshRemoteInfo().then((r) => {
    if (!r.ok) { vmInfoLoaded = false; toast(r.message, 5000); return; }
    adoptOrphansQuietly();
  });
  resumeRuns();
}

// 缺口之后的重建：读 VM 上 claude 的会话记录（history.loadSession），替换本机这个对话的消息。读不到就保留现在的显示和缺口提示
async function rebuildFromTranscript(s, claudeSessionId) {
  const id = claudeSessionId || s.claudeId;
  if (!id) return;
  const r = await api.historyLoad(id);
  if (!r || !r.ok || !Array.isArray(r.messages)) { toast(`没能按 VM 上的会话记录补全「${s.title}」：${(r && r.message) || '读取失败'}`, 5000); return; }
  // 读的过程中又开始了新的一轮：这一轮的显示不能被盖掉，等下次缺口再说
  if (live[s.id]) return;
  s.messages = r.messages;
  s.updatedAt = Math.max(s.updatedAt || 0, r.mtime || 0);
  save(s.id);
  if (s.id === currentId) renderAll(); else renderSidebar();
}

// 连上之后接回本机记着会话的对话（p1c design.md 决策 5「启动和接回」）：补上关闭期间的输出，还在进行的一轮接着显示，
// 待回答的请求显示卡片。中转端已经没有的会话清掉 sid，下次发消息重新开
async function resumeRuns() {
  const list = data.sessions.filter((s) => s.deepseaSid && !live[s.id]);
  if (!list.length) return;
  const r = await api.resumeRuns(list.map((s) => ({ sessionId: s.id, sid: s.deepseaSid, lastSeq: s.lastSeq || 0, perm: typeof side !== 'undefined' ? side.permOf(s) : 'auto' })));
  if (!r || !r.ok) { if (r && r.message) toast(`接回对话失败：${r.message}`, 5000); return; }
  const cleared = new Set(r.cleared || []);
  for (const s of data.sessions) {
    if (!s.deepseaSid || !cleared.has(s.deepseaSid)) continue;
    s.deepseaSid = null;
    s.lastSeq = 0;
    save(s.id);
  }
  if (cleared.size) renderSidebar();
}
api.onState(({ state, message }) => {
  vmState = state;
  if (state === 'closed') vmInfoLoaded = false;
  vmReady();
  const c = $('#conn');
  c.className = 'conn ' + (STATE_CLASS[state] || 'error');
  if (typeof newUi !== 'undefined') newUi.renderAcct();
  c.querySelector('.conn-text').textContent = message || state;
  c.title = state === 'connected' ? '已连接' : '点击重新连接';
});
$('#conn').onclick = async () => {
  const r = await api.connect();
  if (!r.ok) toast(r.message, 4000);
};

// ---------- 启动 ----------
$('#btn-new').onclick = () => startNewChat(null);
$('#btn-new-group').onclick = createGroup;
$('#btn-settings-side').onclick = openSettings;
api.onMenuSettings(() => { if (!document.querySelector('.overlay')) openSettings(); });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === ',') { e.preventDefault(); if (!document.querySelector('.overlay')) openSettings(); }
});
api.appVersion().then((v) => {
  const b = $('#ver-link');
  b.textContent = 'v' + v;
  // 本地打的测试版：版本号里带 -test，旁边标「测试版」，免得和正式版搞混
  if (/-test/.test(v)) { b.textContent = 'v' + v.replace(/-test.*/, ''); b.appendChild(el('span', 'ver-test', '测试版')); b.title = '本地测试版 ' + v; }
});
$('#title').onclick = () => currentId && renameSession(currentId);
$('#search').addEventListener('input', (e) => { searchText = e.target.value.trim().toLowerCase(); msgSearch.query(searchText); renderSidebar(); });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); startNewChat(null); }
});
// Esc 停止当前回复（和 Claude Code 一样）。捕获阶段先判断：有弹窗、菜单、预览、编辑框开着时，Esc 留给它们关闭自己
let lastEscAt = 0;
function escStop(e) {
  const menu = document.querySelector('#menu:not(.hidden)');
  if (menu) { if (e) e.preventDefault(); hideMenu(); return; }
  if (!currentId || !live[currentId]) return;
  if (typeof slash !== 'undefined' && slash.open) return;
  // 旁问模式下 Esc 是退出旁问
  if (typeof side !== 'undefined' && side.btwOn) return;
  if (document.querySelector('.overlay, .edit-box')) return;
  // 后台任务、上下文、额度这几个小面板自己不处理 Esc：顺手关掉，别让它们挡住停止
  document.querySelectorAll('.tk-pop, .ctx-pop').forEach((n) => (n.classList.contains('tk-pop') ? tasksPanel.close() : n.remove()));
  if (e) { e.preventDefault(); e.stopPropagation(); } // 停止优先：预览框不跟着关
  stopRun(currentId).then((ok) => { if (ok) toast('已停止'); });
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing) return;
  lastEscAt = Date.now();
  escStop(e);
}, true);
// 预览里的网页拿着键盘焦点时，Esc 到不了这个页面：由主进程转一份过来（页面自己收到过的按键不重复处理）
api.onEsc(() => setTimeout(() => { if (Date.now() - lastEscAt > 150) escStop(null); }, 40));

// 一次性：以前分组是所有服务器共用的，现在每台服务器各有各的。每台服务器各复制一套同样的分组（之后互相独立，改名、删除、排序都互不影响），
// 对话归到它所在服务器的那一份里
function migrateGroupsPerServer() {
  if (data.ui.groupsPerServer || !(data.servers || []).length) return;
  data.ui.groupsPerServer = true;
  const out = [];
  for (const g of data.groups) {
    if (g.serverId) { out.push(g); continue; }
    for (const sv of data.servers) {
      const c = { ...g, id: uid(), serverId: sv.id };
      data.sessions.forEach((x) => { if (x.groupId === g.id && x.serverId === sv.id) x.groupId = c.id; });
      out.push(c);
    }
    data.sessions.forEach((x) => { if (x.groupId === g.id) x.groupId = null; });
  }
  data.groups = out;
  save();
}

// 等所有脚本（preview.js / files.js 等）都执行完再启动
document.addEventListener('DOMContentLoaded', async function init() {
  if (api.platform === 'darwin') document.body.classList.add('mac');
  hydrateIcons();
  data = await api.loadData();
  data.ui = data.ui || {};
  // 一次性：新对话默认模型和子代理模型改成默认带 1M 上下文（之后用户自己取消勾选的不再改回去）
  if (!data.settings.model1mDefault) {
    data.settings.model1mDefault = true;
    if (data.settings.model) data.settings.model = with1m(data.settings.model);
    if (data.settings.subagentModel) data.settings.subagentModel = with1m(data.settings.subagentModel);
    save();
  }
  try { migrateGroupsPerServer(); } catch (e) { console.error('分组拆分失败，保持原样：', e); }
  // 默认用「雾灰」主题：每个人只切一次，之后自己在 设置 → 主题 里选了哪个就是哪个
  if (typeof newUi !== 'undefined' && !data.ui.slateDefault) {
    data.ui.slateDefault = true;
    if (!newUi.on()) newUi.setStyle('slate');
    save();
  }
  // 一次性：默认模型改为「跟随 Claude Code 默认（当前最高档）+ 1M」，清掉之前被选成 Sonnet 等的保存值，之后在设置里自己选的不再动
  if (!data.settings.modelDefaultV2) {
    data.settings.modelDefaultV2 = true;
    delete data.settings.model;
    delete data.settings.subagentModel;
    save();
  }
  // 一次性：「新对话的默认思考强度」以前记下了但从来没生效过（新对话实际都按默认档跑）。这一版开始会真的生效，
  // 所以先清掉以前留下的值，保持实际行为不变；想要的话在新对话页重新选一次
  if (!data.settings.newChatEffortV2) {
    data.settings.newChatEffortV2 = true;
    data.settings.effort = '';
    save();
  }
  // 没记模型的老对话按各自上一轮实际用的模型定下来（每次启动都看一眼，没有要整理的就什么都不做）
  try { if (migrateSessionModels()) save(); } catch (e) { console.error('整理对话模型失败', e); }
  // 上次异常退出时还在"回复中"的工具，标记为结束
  for (const s of data.sessions) {
    for (const m of s.messages) {
      if (m.role === 'assistant') m.blocks.forEach((b) => { if (b.type === 'tool' && b.status === 'running') b.status = 'err'; if (b.perm && b.perm.state === 'pending') b.perm.state = 'expired'; });
    }
  }
  const recent = [...data.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  currentId = recent ? recent.id : null;
  useDraftFor(currentId);
  if (typeof newUi !== 'undefined') newUi.apply();
  renderAll();
  if (typeof updateBadge === 'function') updateBadge();
  renderModel();
  migrateServers();
  repairOrphanSessions();
  // 以前编辑、回退另存的对话（标题结尾带「（编辑前）」「（回退前）」）：一次性挪进「历史版本」
  if (!data.ui.historyMigrated) {
    data.ui.historyMigrated = 1;
    for (const x of data.sessions) if (!x.history && !live[x.id] && /（(编辑|回退)前[^）]*）$/.test(x.title || '')) { x.history = { kind: 'old', at: Date.now() }; x.pinned = false; }
    save();
  }
  renderSidebar();
  api.closeToBg(data.settings.closeToBg !== false);
  $('#input').focus();
  appStarted = true;
  vmReady();
});
