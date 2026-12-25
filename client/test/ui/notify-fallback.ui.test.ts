// 系统通知连续发不出来时，「回到前台停止闪烁」的监听只挂一个（p1c 审查意见 M10），不会累积到 MaxListenersExceededWarning。
// 窗口是否在前台用替身控制：主进程里把 isFocused 换成返回 false。
// 通知在主进程里直接发（不经界面），整个过程在主进程的事件循环里按顺序完成，不轮询。
import { expect, test } from 'vitest';
import { launchDeepSea } from '../ui-kit/index.ts';

const FAILS = 12;

test('通知连续失败：任务栏每次都闪，focus 监听只多一个；回到前台后停止闪烁', async () => {
  const deepsea = await launchDeepSea({ stubs: { notificationFails: true } });
  try {
    const before = await deepsea.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!;
      w.isFocused = () => false;
      return w.listenerCount('focus');
    });
    // 在主进程里直接发 notify:system（和界面经 IPC 发来的走同一个处理函数），不轮询等：替身在 setImmediate 里发 failed，
    // 发完后再等两轮 setImmediate，12 个 failed 都已处理完，闪烁次数可以直接断言，不靠等待期限（16.3 全量测试里
    // 原来的轮询用默认 1 秒期限，负载下只数到 11 次）
    await deepsea.app.evaluate(async ({ ipcMain }, n) => {
      for (let i = 0; i < n; i++) ipcMain.emit('notify:system', {}, { title: 'DeepSea', body: `deepsea-test-${i}`, sid: null, kind: 'done' });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }, FAILS);
    const flashes = async (): Promise<unknown[]> => (await deepsea.stubCalls()).filter((c) => c.name === 'BrowserWindow.flashFrame').map((c) => c.args[0]);
    // 前提：每次失败都走了退路（任务栏闪烁）
    expect((await flashes()).filter((a) => a === true).length).toBe(FAILS);
    const after = await deepsea.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.listenerCount('focus'));
    expect(after - before).toBe(1);
    // 回到前台：停止闪烁，监听摘掉（emit 是同步的）
    await deepsea.app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.emit('focus'));
    expect((await flashes()).filter((a) => a === false).length).toBe(1);
    expect(await deepsea.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.listenerCount('focus'))).toBe(before);
  } finally {
    await deepsea.close();
  }
});
