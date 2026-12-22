/* global api, data, save, openWizard */
'use strict';

// 只有一台 VM（p1c design.md 决策 4）：data.servers 固定为这一台，对话和分组都归它。
// 原来的全局函数名保留（别的模块不加判断就调用），返回这一台；没有服务器列表、添加、切换的界面。
const VM_SERVER_ID = 'vm';

// 原来是取出一台服务器的连接参数，随请求传给主进程；现在主进程只有一个连接，不用传
const pickServer = () => null;

function curServer() {
  return (data.servers || [])[0] || null;
}

function serverLabel() {
  return 'VM';
}

// 邮箱不需要打码（用户确认过），保留函数名方便以后改
function maskEmail(e) {
  return e || '';
}

// VM 上 Claude 用的账号：Claude 账号登录能拿到邮箱和套餐；长期令牌只能靠备注
function accountText(s) {
  if (!s) return '';
  const a = s.account || {};
  if (a.loggedIn === false) return '未登录 Claude';
  const plan = a.plan ? { ultra: 'Ultra', max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' }[a.plan] || a.plan : '';
  if (a.email) return [maskEmail(a.email), plan].filter(Boolean).join(' · ');
  if (s.accountLabel) return s.accountLabel;
  if (a.method === 'oauth_token') return '长期令牌';
  if (a.method) return a.method;
  return '';
}

async function refreshAccount() {
  const s = curServer();
  if (!s) return;
  const r = await api.account();
  if (!r.ok) return;
  s.account = { email: r.email, plan: r.plan, method: r.method, loggedIn: r.known ? r.loggedIn : null, os: r.os, at: Date.now() };
  save();
  if (typeof renderUsage === 'function') renderUsage();
}

// 启动时：服务器固定为这一台 VM，所有对话和分组都归它
function migrateServers() {
  let changed = false;
  const s = curServer();
  if (!s || s.id !== VM_SERVER_ID || data.servers.length !== 1) {
    data.servers = [{ id: VM_SERVER_ID, workdir: data.settings.workdir || '~/workspace', ...(s && s.account ? { account: s.account } : {}) }];
    changed = true;
  }
  if (data.currentServer !== VM_SERVER_ID) {
    data.currentServer = VM_SERVER_ID;
    changed = true;
  }
  for (const x of [...data.sessions, ...data.groups]) {
    if (x.serverId !== VM_SERVER_ID) {
      x.serverId = VM_SERVER_ID;
      changed = true;
    }
  }
  if (changed) save();
}

// 新建的对话也归这一台：没有归属的补上（原来按来源对话找回服务器）
function repairOrphanSessions() {
  let n = 0;
  for (const s of data.sessions) {
    if (s.serverId) continue;
    s.serverId = VM_SERVER_ID;
    n++;
  }
  if (n) save();
}

function sessionOnCurrentServer() {
  return true;
}

// 配置向导完成后：只记工作文件夹
function applyServerResult(settings) {
  if (settings && settings.workdir) data.settings.workdir = settings.workdir;
  syncServerFromSettings();
  save();
}

// 设置里改了工作文件夹：写回这台 VM 的记录
function syncServerFromSettings() {
  const s = curServer();
  if (s) s.workdir = data.settings.workdir || '~/workspace';
}

function resetServerViews() {
  if (typeof caps !== 'undefined') { caps.global = null; caps.status = null; }
  if (typeof historyView !== 'undefined') historyView.items = null;
  if (typeof fm !== 'undefined') { fm.cur = null; fm.back = []; fm.fwd = []; fm.items = []; fm.seq++; }
}

// 只有一台，不用切换
async function switchServer() {}

function renderServerSwitcher() {}

// 原来是菜单里「切换服务器」「添加服务器…」那几项
function serverItems() {
  return [];
}
function serverMenu() {}

// 重新登录 Claude（令牌过期、换账号）：直接进入向导的登录步骤
function openLogin() {
  openWizard(true, { startAt: 'auth' });
}
