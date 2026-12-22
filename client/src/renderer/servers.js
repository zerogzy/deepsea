/* global api, data, save, toast */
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

// 启动时：服务器固定为这一台 VM，所有对话和分组都归它。
// Claude 账号信息（邮箱、组织、套餐）不显示也不存（规格「不显示 Claude 账号信息和额度」）：以前存下的一并清掉
function migrateServers() {
  let changed = false;
  const s = curServer();
  if (!s || s.id !== VM_SERVER_ID || data.servers.length !== 1) {
    data.servers = [{ id: VM_SERVER_ID, workdir: data.settings.workdir || '~/workspace' }];
    changed = true;
  }
  for (const x of data.servers) {
    if ('account' in x || 'accountLabel' in x) {
      delete x.account;
      delete x.accountLabel;
      changed = true;
    }
  }
  if (data.ui && 'claudeAccount' in data.ui) {
    delete data.ui.claudeAccount;
    changed = true;
  }
  // 以前用 Claude 登录凭证问来的模型版本列表、以前记的订阅额度、折算人民币的汇率，不再用
  for (const k of ['modelVersions', 'usage', 'fx']) {
    if (data.ui && k in data.ui) {
      delete data.ui[k];
      changed = true;
    }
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

// Claude 由管理员在后台登录（p1c design.md 决策 11）：额度面板（第 12 组删）里还有这个按钮
function openLogin() {
  toast('VM 上的 Claude 由管理员登录，请联系管理员', 4000);
}
