// 场景测试：desktop-client「渲染进程隔离」（p1c design.md 决策 12、14）。
//
// - 每个用例各自启动一次应用，结束时 close()（有页面错误或 console.error 时在 close 里报错）；
// - 只按 ids.ts 找元素；
// - 「打开新窗口」用 example.invalid（RFC 6761 保留域名，解析不到），shell.openExternal 已被 stubs.cjs 替换，不访问外网。
import { expect, test } from 'vitest';
import type { WebPreferences } from 'electron';
import { launchMoor } from '../../ui-kit/index.ts';
import { ids } from '../../ui/ids.ts';

/** window.open 之后等多久再数窗口：新窗口若会出现，这段时间足够它建出来。 */
const NEW_WINDOW_WAIT_MS = 1_500;

test('渲染进程隔离 / 渲染进程里没有 Node', async () => {
  const moor = await launchMoor();
  try {
    await moor.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const types = await moor.window.evaluate(() => ({
      require: typeof (globalThis as { require?: unknown }).require,
      process: typeof (globalThis as { process?: unknown }).process,
    }));
    expect(types).toEqual({ require: 'undefined', process: 'undefined' });
  } finally {
    await moor.close();
  }
});

test('渲染进程隔离 / 窗口设置', async () => {
  const moor = await launchMoor();
  try {
    await moor.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    // getLastWebPreferences 是 WebContents 上未写进 electron.d.ts 的方法（Electron 44 的 electron.exe 里有），
    // 返回创建窗口时生效的 webPreferences；先确认它存在，不存在就让用例失败而不是读到空值
    const prefs = await moor.app.evaluate(({ BrowserWindow }) => {
      const wins = BrowserWindow.getAllWindows();
      if (wins.length !== 1) throw new Error(`expected exactly 1 window, got ${wins.length}`);
      const wc = wins[0]!.webContents as unknown as { getLastWebPreferences?: () => WebPreferences | null };
      if (typeof wc.getLastWebPreferences !== 'function') throw new Error('webContents.getLastWebPreferences is not available');
      const p = wc.getLastWebPreferences();
      if (p === null || p === undefined) throw new Error('getLastWebPreferences returned nothing');
      return { sandbox: p.sandbox, contextIsolation: p.contextIsolation, nodeIntegration: p.nodeIntegration };
    });
    expect(prefs).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false });
  } finally {
    await moor.close();
  }
});

test('渲染进程隔离 / 打开新窗口', async () => {
  const moor = await launchMoor();
  try {
    await moor.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const countMain = () => moor.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const mainBefore = await countMain();
    const pagesBefore = moor.app.windows().length;
    expect(mainBefore).toBe(1);
    expect(pagesBefore).toBe(1);

    // 测试代码按 Node 类型检查（没有 DOM 的 lib），window.open 按最小的形状声明
    await moor.window.evaluate(() => {
      (globalThis as unknown as { open: (url: string) => unknown }).open('https://example.invalid/');
    });
    await new Promise((r) => setTimeout(r, NEW_WINDOW_WAIT_MS));

    expect(await countMain()).toBe(mainBefore);
    expect(moor.app.windows().length).toBe(pagesBefore);
    // 规格只要求没有新窗口。决策 12 的 setWindowOpenHandler 对 http/https 会交给 shell.openExternal
    // （测试里被替换，只记调用，见 moor.stubCalls()），这里不断言它被调用与否。
  } finally {
    await moor.close();
  }
});

test('渲染进程隔离 / 不跳出应用页面（补充，决策 12 的 will-navigate）：跳到别的 file: 页面被阻止', async () => {
  const moor = await launchMoor();
  try {
    await moor.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const before = moor.window.url();
    expect(before).toMatch(/^file:.*\/renderer\/index\.html$/);
    await moor.window.evaluate(() => {
      (globalThis as unknown as { location: { href: string } }).location.href = 'file:///C:/Windows/win.ini';
    });
    await new Promise((r) => setTimeout(r, NEW_WINDOW_WAIT_MS));
    expect(moor.window.url()).toBe(before);
    // 被取消的导航之后 Playwright 的 locator 会一直等（实测），直接在页面里查根元素还在
    const root = await moor.window.evaluate(() => (globalThis as unknown as { document: { body: { getAttribute(n: string): string | null } } }).document.body.getAttribute('data-testid'));
    expect(root).toBe(ids.app);
    expect(await moor.stubCalls()).not.toContainEqual(expect.objectContaining({ name: 'shell.openExternal' }));
  } finally {
    await moor.close();
  }
});
