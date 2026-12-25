// 界面测试在主进程里替换 Electron 的几个方法（p1c design.md 决策 14）。
// launchDeepSea 以 `electron -r stubs.cjs <应用目录>` 启动，本文件在应用的 main.js 之前运行；
// 配置来自环境变量 DEEPSEA_TEST_STUBS（JSON，见 launch.ts 的 DeepSeaStubs），调用记在 globalThis.__deepseaTestStubCalls。
// main.js 解构的是同一批模块对象，改这些对象上的方法就会生效。
'use strict';
const electron = require('electron');

// 先记下 PID：应用加载出错、launch 没返回时，launchDeepSea 按它结束进程
if (process.env.DEEPSEA_TEST_PID_FILE) require('node:fs').writeFileSync(process.env.DEEPSEA_TEST_PID_FILE, String(process.pid));

const config = JSON.parse(process.env.DEEPSEA_TEST_STUBS || '{}');
const calls = [];
globalThis.__deepseaTestStubCalls = calls;

function record(name, args) {
  try {
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
  } catch {
    calls.push({ name, args: [] });
  }
}

if (config.openDialog !== undefined) {
  electron.dialog.showOpenDialog = async (...args) => {
    record('dialog.showOpenDialog', args.filter((a) => !(a instanceof electron.BrowserWindow)));
    const filePaths = config.openDialog === null ? [] : config.openDialog;
    return { canceled: filePaths.length === 0, filePaths };
  };
  electron.dialog.showOpenDialogSync = (...args) => {
    record('dialog.showOpenDialogSync', args.filter((a) => !(a instanceof electron.BrowserWindow)));
    return config.openDialog === null || config.openDialog.length === 0 ? undefined : config.openDialog;
  };
}

if (config.saveDialog !== undefined) {
  electron.dialog.showSaveDialog = async (...args) => {
    record('dialog.showSaveDialog', args.filter((a) => !(a instanceof electron.BrowserWindow)));
    return config.saveDialog === null ? { canceled: true, filePath: '' } : { canceled: false, filePath: config.saveDialog };
  };
  electron.dialog.showSaveDialogSync = (...args) => {
    record('dialog.showSaveDialogSync', args.filter((a) => !(a instanceof electron.BrowserWindow)));
    return config.saveDialog === null ? undefined : config.saveDialog;
  };
}

// 主进程出错时 Electron 会弹错误框、应用卡住不退出：测试里改为写到 stderr 并以 70 退出，让启动或用例尽快失败
electron.dialog.showErrorBox = (title, content) => {
  record('dialog.showErrorBox', [title, content]);
  process.stderr.write(`deepsea-test: error box: ${title}\n${content}\n`);
  electron.app.exit(70);
};

// 外部链接一律不真的打开：测试不该弹出浏览器
electron.shell.openExternal = async (...args) => {
  record('shell.openExternal', args);
};

// 系统通知一律不真的弹出，show() 记下标题和正文（第 15 组「通知」）：
// notificationFails 时发出 failed 事件（模拟系统通知发不出来），否则发出 show 事件（模拟发出成功）
electron.Notification.prototype.show = function show() {
  record('Notification.show', [{ title: this.title, body: this.body }]);
  if (config.notificationFails === true) setImmediate(() => this.emit('failed', { sender: this }, 'deepsea-test: notification failed'));
  else setImmediate(() => this.emit('show', { sender: this }));
};

// 任务栏闪烁：记下 flashFrame 的参数（第 15 组「通知」），照常调用原来的方法
const originalFlashFrame = electron.BrowserWindow.prototype.flashFrame;
electron.BrowserWindow.prototype.flashFrame = function flashFrame(...args) {
  record('BrowserWindow.flashFrame', args);
  return originalFlashFrame.apply(this, args);
};

if (config.encryptionAvailable === false) {
  electron.safeStorage.isEncryptionAvailable = () => false;
  electron.safeStorage.encryptString = () => {
    throw new Error('deepsea-test: encryption is not available');
  };
}
