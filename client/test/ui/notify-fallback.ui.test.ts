// 系统通知连续发不出来时，「回到前台停止闪烁」的监听只挂一个（p1c 审查意见 M10），不会累积到 MaxListenersExceededWarning。
// 窗口是否在前台用替身控制：主进程里把 isFocused 换成返回 false。
import { expect, test } from 'vitest';
import { launchMoor } from '../ui-kit/index.ts';

const FAILS = 12;

test('通知连续失败：任务栏每次都闪，focus 监听只多一个；回到前台后停止闪烁', async () => {
  const moor = await launchMoor({ stubs: { notificationFails: true } });
  try {
    const before = await moor.app.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0]!;
      w.isFocused = () => false;
      return w.listenerCount('focus');
    });
    await moor.window.evaluate((n) => {
      const api = (globalThis as unknown as { api: { notifySystem(o: Record<string, unknown>): void } }).api;
      for (let i = 0; i < n; i++) api.notifySystem({ title: 'Moor', body: `moor-test-${i}`, sid: null, kind: 'done' });
    }, FAILS);
    const flashes = async (): Promise<unknown[]> => (await moor.stubCalls()).filter((c) => c.name === 'BrowserWindow.flashFrame').map((c) => c.args[0]);
    // 前提：每次失败都走了退路（任务栏闪烁）
    await expect.poll(async () => (await flashes()).filter((a) => a === true).length).toBe(FAILS);
    const after = await moor.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.listenerCount('focus'));
    expect(after - before).toBe(1);
    // 回到前台：停止闪烁，监听摘掉
    await moor.app.evaluate(({ BrowserWindow }) => void BrowserWindow.getAllWindows()[0]!.emit('focus'));
    await expect.poll(async () => (await flashes()).filter((a) => a === false).length).toBe(1);
    expect(await moor.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.listenerCount('focus'))).toBe(before);
  } finally {
    await moor.close();
  }
});
