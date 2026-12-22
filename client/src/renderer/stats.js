/* global el, esc, data, save, prettyModel, fmtTokens, EFFORT_LABEL, openSession, closeModal */
'use strict';

// ---------- 用量统计（设置 → 用量统计；/stats、/usage、/cost） ----------
// 只统计在本软件里发起的对话：每轮结束时 Claude Code 报告各模型用了多少 token，以及它按 Anthropic API 公开价格算出的金额。
// 不查 Claude 账号、不显示订阅额度（p1c 决策 8、10）。
//
// 计数口径（和 ccusage 等工具一样分四类）：输入、输出、缓存写入、缓存读取，金额直接用 Claude Code 的 costUSD。
// Claude Code 报的是「这个进程的累计值」，续接对话时还可能带上这段对话以前的累计（实测：第二轮报的是两轮之和），
// 所以每轮都减掉上一次看到的数，只记增量。
//
// 存法：data.stats.days['2026-10-14']['模型|强度|对话'] = [输入, 输出, 缓存写入, 缓存读取, 金额, 轮数]
// 金额只显示美元，不折算人民币（不为汇率联网）。
const STATS_V = 2;

// 以前的键是「模型|强度|服务器|对话」（更早的没有「对话」）：去掉服务器这一段
function migrateStats(st) {
  for (const day of Object.values(st.days || {})) {
    for (const key of Object.keys(day)) {
      const p = key.split('|');
      const nk = [p[0] || '', p[1] || '', p.length >= 4 ? p[3] || '' : ''].join('|');
      if (nk === key) continue;
      const v = day[key];
      delete day[key];
      const row = day[nk] || (day[nk] = [0, 0, 0, 0, 0, 0]);
      for (let i = 0; i < 6; i++) row[i] += v[i] || 0;
    }
  }
  st.v = STATS_V;
}

function statsStore() {
  data.stats = data.stats || { v: STATS_V, since: Date.now(), days: {} };
  if (data.stats.v !== STATS_V) migrateStats(data.stats);
  return data.stats;
}

const dayKey = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const totalOf = (mu) => Object.values(mu || {}).reduce((a, x) => a + x.in + x.out + x.cr + x.cw, 0);

// ev: { modelUsage: { 模型: { in, out, cr, cw, cost } }, turn, first }；lv：这轮的运行状态（记着模型和强度）
// 进程里的第一次结果：续接、回退、分支、导入的对话，Claude Code 会把原对话以前的累计用量也带进来，要先减掉。
// 依次找：这个对话上次记下的读数、分支来源对话的读数、回退前的读数；累计值 ≥ 读数 + 这一轮主模型的用量，才说明带上了它。
// 都对不上但累计明显比这一轮多（导入的、来源读数已经变了的）：只记这一轮主模型自己的用量，避免把以前的重复算一遍
const covers = (cur, snap, turn) => totalOf(cur) >= totalOf(snap) + turn && Object.entries(snap).every(([m, x]) => cur[m] && cur[m].in + cur[m].out + cur[m].cr + cur[m].cw >= x.in + x.out + x.cr + x.cw);
function firstBase(s, cur, ev, lv) {
  const turn = ev.turn || 0;
  const src = lv.forkFrom && data.sessions.find((x) => x.tokSnap && x.tokSnap.id === lv.forkFrom);
  const cands = [s.tokSnap && s.tokSnap.id === s.claudeId && s.tokSnap.mu, src && src.tokSnap.mu, s.tokSnap && s.tokSnap.mu].filter(Boolean);
  const hit = cands.find((snap) => covers(cur, snap, turn));
  if (hit) return hit;
  const tu = ev.turnUsage;
  if (!tu || totalOf(cur) <= turn * 1.2 + 2000) return {};
  // 主模型：用量最多、而且装得下这一轮的那个
  const tot = (x) => x.in + x.out + x.cr + x.cw;
  const mm = Object.keys(cur).filter((m) => tot(cur[m]) >= turn).sort((a, b) => tot(cur[b]) - tot(cur[a]))[0];
  const base = JSON.parse(JSON.stringify(cur));
  if (mm) {
    // 金额按价格权重（输入 1、输出 5、写缓存 1.25、读缓存 0.1）分摊出这一轮的部分
    const w = (x) => x.in + x.out * 5 + x.cw * 1.25 + x.cr * 0.1;
    const x = cur[mm];
    const share = w(x) > 0 ? Math.min(1, w(tu) / w(x)) : 0;
    base[mm] = { in: Math.max(0, x.in - tu.in), out: Math.max(0, x.out - tu.out), cr: Math.max(0, x.cr - tu.cr), cw: Math.max(0, x.cw - tu.cw), cost: x.cost * (1 - share) };
  }
  return base;
}

function recordTokens(s, ev, lv) {
  const cur = ev.modelUsage || {};
  let base = lv.tokPrev;
  if (ev.first || !base) base = firstBase(s, cur, ev, lv);
  lv.tokPrev = cur;
  s.tokSnap = { id: s.claudeId, mu: cur };

  const delta = {};
  for (const [m, x] of Object.entries(cur)) {
    const b = base[m] || { in: 0, out: 0, cr: 0, cw: 0, cost: 0 };
    const d = { in: Math.max(0, x.in - b.in), out: Math.max(0, x.out - b.out), cr: Math.max(0, x.cr - b.cr), cw: Math.max(0, x.cw - b.cw), cost: Math.max(0, x.cost - b.cost) };
    if (d.in + d.out + d.cr + d.cw > 0) delta[m] = d;
  }
  const models = Object.keys(delta);
  if (!models.length) return;
  // 选的强度算在这一轮的主模型（花费最多的那个）上；其他模型是子任务 / 后台用的
  const main = models.reduce((a, b) => (delta[b].cost > delta[a].cost ? b : a));
  const st = statsStore();
  const day = (st.days[dayKey(Date.now())] = st.days[dayKey(Date.now())] || {});
  for (const m of models) {
    const key = `${m}|${m === main ? lv.effort || '' : '-'}|${s.id}`;
    const row = day[key] || (day[key] = [0, 0, 0, 0, 0, 0]);
    const d = delta[m];
    row[0] += d.in; row[1] += d.out; row[2] += d.cw; row[3] += d.cr; row[4] += d.cost;
    if (m === main) row[5] += 1;
  }
}

// ---------- 页面 ----------
// token 数一律千分位全数（1,234,567），金额一律美元四位小数（$0.1234）
const fmtFull = (n) => Math.round(n).toLocaleString('en-US');
const fmtUsd = (v) => '$' + v.toFixed(4);
const tokOf = (v) => v[0] + v[1] + v[2] + v[3];

// 表格的一行：名称格 + 输入、输出、缓存写入、缓存读取、合计、金额；带分组和键，方便按行找
function statsRowHTML(group, key, nameHTML, v, cls) {
  return `<div class="sx-tr sx-n${cls ? ' ' + cls : ''}" data-testid="stats-row" data-stats-group="${esc(group)}" data-stats-key="${esc(key)}">
    ${nameHTML}
    <span data-testid="stats-input">${fmtFull(v[0])}</span><span data-testid="stats-output">${fmtFull(v[1])}</span>
    <span data-testid="stats-cache-write">${fmtFull(v[2])}</span><span data-testid="stats-cache-read">${fmtFull(v[3])}</span>
    <span data-testid="stats-total">${fmtFull(tokOf(v))}</span><span class="sx-cost" data-testid="stats-cost">${fmtUsd(v[4])}</span></div>`;
}
const STATS_HEAD = (first) => `<div class="sx-tr sx-n sx-th"><span>${first}</span><span>输入</span><span>输出</span><span>缓存写入</span><span>缓存读取</span><span>合计</span><span>金额</span></div>`;

const statsView = {
  range: '30',
  armed: false,

  open(pane) {
    this.pane = pane;
    this.render();
  },

  // 按范围筛出来的明细：[{ day, model, effort, sid, v: [6 个数] }]
  rows() {
    const st = statsStore();
    const today = dayKey(Date.now());
    const from = this.range === 'all' ? '' : this.range === 'today' ? today : dayKey(Date.now() - (Number(this.range) - 1) * 86400000);
    const out = [];
    for (const [day, m] of Object.entries(st.days)) {
      if (day < from) continue;
      for (const [key, v] of Object.entries(m)) {
        const [model, effort, sid] = key.split('|');
        out.push({ day, model, effort, sid: sid || '', v });
      }
    }
    return out;
  },

  render() {
    const pane = this.pane;
    if (!pane) return;
    const st = statsStore();
    const rows = this.rows();
    const sum = (list) => list.reduce((a, r) => a.map((x, i) => x + r.v[i]), [0, 0, 0, 0, 0, 0]);
    const all = sum(rows);
    const tokens = tokOf(all);
    const inputSide = all[0] + all[2] + all[3];
    const hit = inputSide ? Math.round((all[3] / inputSide) * 100) : 0;
    const since = new Date(st.since);

    pane.innerHTML = `
      <div class="sx-head">
        <div class="seg sx-range">
          ${[['today', '今天'], ['7', '近 7 天'], ['30', '近 30 天'], ['all', '全部']].map(([k, t]) => `<button data-r="${k}" class="${this.range === k ? 'on' : ''}">${t}</button>`).join('')}
        </div>
      </div>
      <div class="sx-cards">
        <div class="sx-card main"><span>相当于 API 金额</span><b>${fmtUsd(all[4])}</b><em>按 Anthropic API 公开价格估算</em></div>
        <div class="sx-card"><span>总 token</span><b>${fmtTokens(tokens)}</b><em>${fmtFull(tokens)}</em></div>
        <div class="sx-card"><span>对话轮数</span><b>${fmtFull(all[5])}</b><em>${all[5] ? '平均每轮 ' + fmtUsd(all[4] / all[5]) : '—'}</em></div>
        <div class="sx-card"><span>缓存命中</span><b>${hit}%</b><em>输入里从缓存读取的比例</em></div>
      </div>
      <div class="sx-chart"></div>
      <div class="sx-sec">按天 <span class="sx-sub">每天每个模型一行</span></div>
      <div class="sx-table sx-days"></div>
      <div class="sx-sec">按模型</div>
      <div class="sx-table sx-models"></div>
      <div class="sx-sec">按思考强度</div>
      <div class="sx-table sx-efforts"></div>
      <div class="sx-sec">按对话 <span class="sx-sub">从高到低，点一行打开那个对话</span></div>
      <div class="sx-table sx-sessions"></div>
      <div class="sx-foot">
        <p>只统计在本软件里发起的对话，从 ${since.getFullYear()}年${since.getMonth() + 1}月${since.getDate()}日 开始记录，存在这台电脑上。</p>
        <p>金额是 Claude Code 按 Anthropic API 公开价格算的估算值（输入、输出、缓存写入、缓存读取分别计价），用来对比「如果按量付费要花多少」，不是实际扣费。</p>
        <button class="mp-link sx-reset">${this.armed ? '再点一次确认清空' : '清空统计'}</button>
      </div>`;

    pane.querySelectorAll('.sx-range button').forEach((b) => (b.onclick = () => { this.range = b.dataset.r; this.render(); }));
    pane.querySelector('.sx-reset').onclick = () => {
      if (!this.armed) {
        this.armed = true;
        this.render();
        clearTimeout(this.armTimer);
        this.armTimer = setTimeout(() => { this.armed = false; this.render(); }, 3000);
        return;
      }
      this.armed = false;
      data.stats = { v: STATS_V, since: Date.now(), days: {} };
      save();
      this.render();
    };

    this.drawChart(pane.querySelector('.sx-chart'), rows);
    const empty = '<div class="sx-empty">这段时间还没有记录。发起对话后，每轮结束都会记在这里。</div>';
    const modelCell = (m) => `<span class="sx-name" title="${esc(m)}"><b>${esc(prettyModel(m))}</b><em class="sx-dim" data-testid="stats-row-model">${esc(m)}</em></span>`;

    // 按天：每天每个模型一行，新的在上
    const byDay = {};
    rows.forEach((r) => { const k = r.day + '|' + r.model; (byDay[k] = byDay[k] || { day: r.day, m: r.model, list: [] }).list.push(r); });
    const days = Object.values(byDay).map((x) => ({ ...x, v: sum(x.list) })).sort((a, b) => b.day.localeCompare(a.day) || b.v[4] - a.v[4]);
    pane.querySelector('.sx-days').innerHTML = !days.length ? empty : STATS_HEAD('日期 · 模型') +
      days.map(({ day, m, v }) => {
        const [, mo, da] = day.split('-').map(Number);
        return statsRowHTML('day', day, `<span class="sx-name"><b>${mo}月${da}日</b><em class="sx-dim" data-testid="stats-row-model">${esc(m)}</em></span>`, v);
      }).join('');

    // 按模型
    const byModel = {};
    rows.forEach((r) => { (byModel[r.model] = byModel[r.model] || []).push(r); });
    const models = Object.entries(byModel).map(([m, list]) => ({ m, v: sum(list) })).sort((a, b) => b.v[4] - a.v[4] || b.v[1] - a.v[1]);
    pane.querySelector('.sx-models').innerHTML = !models.length ? empty : STATS_HEAD('模型') +
      models.map(({ m, v }) => statsRowHTML('model', m, modelCell(m), v)).join('');

    // 按强度（子任务 / 后台用的模型单独一行）
    const byEffort = {};
    rows.forEach((r) => { (byEffort[r.effort] = byEffort[r.effort] || []).push(r); });
    const order = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
    const efforts = Object.entries(byEffort).map(([e, list]) => ({ e, v: sum(list), models: [...new Set(list.map((r) => prettyModel(r.model)))] }))
      .sort((a, b) => (a.e === '-') - (b.e === '-') || order.indexOf(a.e) - order.indexOf(b.e));
    const effortName = (e) => (e === '-' ? '子任务 / 后台' : e ? (EFFORT_LABEL && EFFORT_LABEL[e]) || e : '默认');
    pane.querySelector('.sx-efforts').innerHTML = !efforts.length ? '' :
      `<div class="sx-tr sx-th sx-e"><span>强度</span><span>用到的模型</span><span>轮数</span><span>token</span><span>金额</span></div>` +
      efforts.map(({ e, v, models: ms }) => `<div class="sx-tr sx-e">
        <span><b>${esc(effortName(e))}</b></span><span class="sx-dim">${esc(ms.join('、'))}</span>
        <span>${e === '-' ? '—' : fmtFull(v[5])}</span><span title="${fmtFull(tokOf(v))}">${fmtTokens(tokOf(v))}</span>
        <span class="sx-cost">${fmtUsd(v[4])}</span></div>`).join('');

    // 按对话：金额从高到低
    const bySid = {};
    rows.forEach((r) => { if (r.sid) (bySid[r.sid] = bySid[r.sid] || []).push(r); });
    const sessions = Object.entries(bySid).map(([sid, list]) => ({ sid, v: sum(list) })).sort((a, b) => b.v[4] - a.v[4] || b.v[1] - a.v[1]);
    const shown = this.allSessions ? sessions : sessions.slice(0, 15);
    const box = pane.querySelector('.sx-sessions');
    box.innerHTML = !sessions.length ? empty : STATS_HEAD('对话') +
      shown.map(({ sid, v }) => {
        const s = data.sessions.find((x) => x.id === sid);
        return statsRowHTML('conversation', sid, `<span class="sx-name"><b>${esc(s ? s.title || '新对话' : '已删除的对话')}</b></span>`, v, s ? 'link' : '');
      }).join('') +
      (sessions.length > 15 ? `<button class="sx-more mp-link">${this.allSessions ? '收起' : `显示全部 ${sessions.length} 个对话`}</button>` : '');
    box.querySelectorAll('.sx-tr.link').forEach((r) => {
      r.title = '打开这个对话';
      r.onclick = () => {
        closeModal(r);
        if (typeof openSession === 'function') openSession(r.dataset.statsKey);
      };
    });
    const more = box.querySelector('.sx-more');
    if (more) more.onclick = () => { this.allSessions = !this.allSessions; this.render(); };
  },

  // 每天一根柱子（金额）；「今天」不画
  drawChart(box, rows) {
    if (this.range === 'today') { box.remove(); return; }
    const n = this.range === 'all' ? Math.min(90, Math.max(7, Math.ceil((Date.now() - statsStore().since) / 86400000) + 1)) : Number(this.range);
    const days = Array.from({ length: n }, (_, i) => dayKey(Date.now() - (n - 1 - i) * 86400000));
    const per = Object.fromEntries(days.map((d) => [d, [0, 0]]));
    rows.forEach((r) => { if (per[r.day]) { per[r.day][0] += r.v[4]; per[r.day][1] += tokOf(r.v); } });
    const max = Math.max(...days.map((d) => per[d][0]), 1e-9);
    box.innerHTML = `<div class="sx-bars">${days.map((d) => {
      const [c, t] = per[d];
      const [, mo, da] = d.split('-').map(Number);
      return `<div class="sx-bar${c ? '' : ' zero'}" title="${mo}月${da}日 · ${fmtUsd(c)} · ${fmtTokens(t)} token"><i style="height:${c ? Math.max(3, (c / max) * 100) : 0}%"></i></div>`;
    }).join('')}</div>
      <div class="sx-axis"><span>${days[0].slice(5).replace('-', '/')}</span><span>每天的估算金额</span><span>今天</span></div>`;
  },
};
