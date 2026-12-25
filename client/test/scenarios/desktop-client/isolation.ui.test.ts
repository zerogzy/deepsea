// 场景测试：desktop-client「渲染进程隔离」（p1c design.md 决策 12、14；p2-manager design.md 决策 17「CSP」加了"主窗口的 CSP"
// "回复里的远程图片"两个场景）。
//
// - 每个用例各自启动一次应用，结束时 close()（有页面错误或 console.error 时在 close 里报错）；
// - 只按 ids.ts 找元素；
// - 「打开新窗口」用 example.invalid（RFC 6761 保留域名，解析不到），shell.openExternal 已被 stubs.cjs 替换，不访问外网；
// - 「主窗口的 CSP」读主窗口页面里的 CSP meta，按指令拆开；某条指令没写时按 default-src 算（浏览器的回退规则）；
// - 「回复里的远程图片」：回复是手写的回放数据（录制 single 里的 "pong" 换成带图片的 Markdown，同 links.ui.test.ts）；
//   "主进程记下的网络请求"：登录后在主进程里给主窗口的 session 装 webRequest.onBeforeRequest，记下每个请求的地址。
//   对照：最后在主进程里用这个 session 发一个到 deepsea-test-probe.invalid 的请求（在 onBeforeRequest 里取消，不出网），
//   等它出现在记录里，说明记录器一直在工作。
import { expect, test } from 'vitest';
import type { WebPreferences } from 'electron';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { launchDeepSea } from '../../ui-kit/index.ts';
import type { DeepSeaApp } from '../../ui-kit/index.ts';
import { ids } from '../../ui/ids.ts';
import { byAttr, chatScenario, newChat, recording, send, UI_WAIT_MS, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';
import type { Json } from './chat-helpers.ts';

/** window.open 之后等多久再数窗口：新窗口若会出现，这段时间足够它建出来。 */
const NEW_WINDOW_WAIT_MS = 1_500;

test('渲染进程隔离 / 渲染进程里没有 Node', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const types = await deepsea.window.evaluate(() => ({
      require: typeof (globalThis as { require?: unknown }).require,
      process: typeof (globalThis as { process?: unknown }).process,
    }));
    expect(types).toEqual({ require: 'undefined', process: 'undefined' });
  } finally {
    await deepsea.close();
  }
});

test('渲染进程隔离 / 窗口设置', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    // getLastWebPreferences 是 WebContents 上未写进 electron.d.ts 的方法（Electron 44 的 electron.exe 里有），
    // 返回创建窗口时生效的 webPreferences；先确认它存在，不存在就让用例失败而不是读到空值
    const prefs = await deepsea.app.evaluate(({ BrowserWindow }) => {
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
    await deepsea.close();
  }
});

test('渲染进程隔离 / 打开新窗口', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const countMain = () => deepsea.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const mainBefore = await countMain();
    const pagesBefore = deepsea.app.windows().length;
    expect(mainBefore).toBe(1);
    expect(pagesBefore).toBe(1);

    // 测试代码按 Node 类型检查（没有 DOM 的 lib），window.open 按最小的形状声明
    await deepsea.window.evaluate(() => {
      (globalThis as unknown as { open: (url: string) => unknown }).open('https://example.invalid/');
    });
    await new Promise((r) => setTimeout(r, NEW_WINDOW_WAIT_MS));

    expect(await countMain()).toBe(mainBefore);
    expect(deepsea.app.windows().length).toBe(pagesBefore);
    // 规格只要求没有新窗口。决策 12 的 setWindowOpenHandler 对 http/https 会交给 shell.openExternal
    // （测试里被替换，只记调用，见 deepsea.stubCalls()），这里不断言它被调用与否。
  } finally {
    await deepsea.close();
  }
});

test('渲染进程隔离 / 不跳出应用页面（补充，决策 12 的 will-navigate）：跳到别的 file: 页面被阻止', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    const before = deepsea.window.url();
    expect(before).toMatch(/^file:.*\/renderer\/index\.html$/);
    await deepsea.window.evaluate(() => {
      (globalThis as unknown as { location: { href: string } }).location.href = 'file:///C:/Windows/win.ini';
    });
    await new Promise((r) => setTimeout(r, NEW_WINDOW_WAIT_MS));
    expect(deepsea.window.url()).toBe(before);
    // 被取消的导航之后 Playwright 的 locator 会一直等（实测），直接在页面里查根元素还在
    const root = await deepsea.window.evaluate(() => (globalThis as unknown as { document: { body: { getAttribute(n: string): string | null } } }).document.body.getAttribute('data-testid'));
    expect(root).toBe(ids.app);
    expect(await deepsea.stubCalls()).not.toContainEqual(expect.objectContaining({ name: 'shell.openExternal' }));
  } finally {
    await deepsea.close();
  }
});

// ---------- 主窗口的 CSP ----------

/** 把 CSP 拆成 指令名 → 来源列表。 */
function parseCsp(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const tokens = part.trim().split(/\s+/).filter((t) => t !== '');
    if (tokens.length === 0) continue;
    const name = tokens[0]!.toLowerCase();
    if (!out.has(name)) out.set(name, tokens.slice(1));
  }
  return out;
}

/** 某条指令实际生效的来源：没写时按 default-src。 */
function effective(csp: Map<string, string[]>, directive: string): string[] {
  const v = csp.get(directive) ?? csp.get('default-src');
  if (v === undefined) throw new Error(`CSP 里既没有 ${directive} 也没有 default-src`);
  return v;
}

test('渲染进程隔离 / 主窗口的 CSP', async () => {
  const deepsea = await launchDeepSea();
  try {
    await deepsea.window.getByTestId(ids.app).waitFor({ state: 'attached' });
    type Doc = { querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null }> };
    const metas = await deepsea.window.evaluate(() => {
      const list = (globalThis as unknown as { document: Doc }).document.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]');
      return Array.from(list, (m) => m.getAttribute('content') ?? '');
    });
    expect(metas.length, `主窗口页面应有一条 CSP：${JSON.stringify(metas)}`).toBe(1);
    const csp = parseCsp(metas[0]!);
    expect(effective(csp, 'connect-src')).toEqual(["'self'"]);
    const img = effective(csp, 'img-src').map((t) => t.toLowerCase());
    expect(img, 'img-src 不应允许 http:').not.toContain('http:');
    expect(img, 'img-src 不应允许 https:').not.toContain('https:');
  } finally {
    await deepsea.close();
  }
});

// ---------- 回复里的远程图片 ----------

const IMG_A = 'https://example.invalid/a.png';
const IMG_B = 'https://example.invalid/b.png';
const PROBE = 'https://deepsea-test-probe.invalid/deepsea-probe';

/** 把对象里所有等于 from 的字符串换成 to，返回换了几处（同 links.ui.test.ts）。 */
function replaceStrings(v: unknown, from: string, to: string): { value: unknown; count: number } {
  if (v === from) return { value: to, count: 1 };
  if (Array.isArray(v)) {
    let count = 0;
    const value = v.map((x) => {
      const r = replaceStrings(x, from, to);
      count += r.count;
      return r.value;
    });
    return { value, count };
  }
  if (v !== null && typeof v === 'object') {
    let count = 0;
    const value: Json = {};
    for (const [k, x] of Object.entries(v)) {
      const r = replaceStrings(x, from, to);
      count += r.count;
      value[k] = r.value;
    }
    return { value, count };
  }
  return { value: v, count: 0 };
}

/** single 的回复文字 "pong" 换成 markdown（流式的 text_delta 和 assistant 消息里的 text 都换；少于两处时报错）。 */
function replyWith(markdown: string): ReplayScript {
  const single = recording('single');
  let total = 0;
  const lines = single.lines.map((l) => {
    if (l.dir !== 'out') return l;
    let obj: unknown;
    try {
      obj = JSON.parse(l.line);
    } catch {
      return l;
    }
    if (obj === null || typeof obj !== 'object') return l;
    const type = (obj as Json).type;
    if (type !== 'stream_event' && type !== 'assistant') return l;
    const r = replaceStrings(obj, 'pong', markdown);
    total += r.count;
    return r.count === 0 ? l : { ...l, line: JSON.stringify(r.value) };
  });
  if (total < 2) throw new Error(`single: expected at least 2 occurrences of "pong", found ${total}`);
  return { ...single, name: 'deepsea-test-remote-image-reply', lines };
}

/** 在主进程里给主窗口的 session 装请求记录器（地址记在 globalThis.__deepseaTestRequests）；PROBE 的请求取消掉。 */
async function recordRequests(deepsea: DeepSeaApp): Promise<void> {
  await deepsea.app.evaluate(({ BrowserWindow }, probe) => {
    const wins = BrowserWindow.getAllWindows();
    if (wins.length !== 1) throw new Error(`expected exactly 1 window, got ${wins.length}`);
    const g = globalThis as { __deepseaTestRequests?: string[] };
    g.__deepseaTestRequests = [];
    wins[0]!.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      g.__deepseaTestRequests!.push(details.url);
      callback(details.url === probe ? { cancel: true } : {});
    });
  }, PROBE);
}

function recordedRequests(deepsea: DeepSeaApp): Promise<string[]> {
  return deepsea.app.evaluate(() => (globalThis as { __deepseaTestRequests?: string[] }).__deepseaTestRequests ?? []);
}

test('渲染进程隔离 / 回复里的远程图片', async () => {
  const script = replyWith(`deepsea-image: ![图](${IMG_A}) and <img src="${IMG_B}">`);
  await chatScenario([script], async ({ deepsea, w }) => {
    await recordRequests(deepsea);
    await newChat(w);
    await send(w, userInputText(script));
    await waitTurnEnd(w);

    // 回复区（这一轮的 assistant 回复）有一个指向 a.png 的链接
    const reply = w.getByTestId(ids.messages.assistant).filter({ hasText: 'deepsea-image' });
    await visible(reply);
    expect(await reply.count(), '应正好有一条带 deepsea-image 的回复').toBe(1);
    const link = byAttr(reply, ids.messages.link, 'href', IMG_A);
    await visible(link);
    expect(await link.count()).toBe(1);

    // 对照：记录器还在工作
    await deepsea.app.evaluate(({ BrowserWindow }, probe) => {
      void BrowserWindow.getAllWindows()[0]!.webContents.session.fetch(probe).catch(() => {});
    }, PROBE);
    await expect.poll(async () => ((await recordedRequests(deepsea)).includes(PROBE) ? 'ok' : '记录里还没有对照请求'), { timeout: UI_WAIT_MS }).toBe('ok');

    // 主进程记下的网络请求里没有发往 example.invalid 的
    const toExample = (await recordedRequests(deepsea)).filter((u) => {
      try {
        const host = new URL(u).hostname;
        return host === 'example.invalid' || host.endsWith('.example.invalid');
      } catch {
        return u.includes('example.invalid');
      }
    });
    expect(toExample).toEqual([]);
  });
});
