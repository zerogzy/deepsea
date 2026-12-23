// 场景测试（界面层）：desktop-client「通知」（p1c design.md 决策 13、14）。
// 放在界面层：窗口在不在前台、系统通知、任务栏闪烁、应用内提示都只在运行的应用里才有。
//
// 造数据：
// - 两个用例各自启动后端和应用（系统通知成功还是失败由启动时的 stubs.notificationFails 定），finally 里先关应用再关后端；
// - stubs 替换 Notification.prototype.show：不真的弹出，记下标题和正文（Notification.show），成功时发 show、失败时发 failed；
//   BrowserWindow.flashFrame 记下参数（BrowserWindow.flashFrame）；都在 moor.stubCalls() 里；
// - "窗口不在前台"：主进程里开一个测试自己的小窗口抢走焦点（不用最小化，原因见 sendToBackground），并断言前提：
//   主窗口 isFocused() 为 false、页面里 document.hasFocus() 为 false。
//   Playwright 默认打开 Chromium 的焦点模拟（document.hasFocus() 总是 true），这里先用 CDP 关掉，页面看到的是真实的焦点；
//   "窗口回到前台"：关掉小窗口，show、focus，并断言前提：isFocused() 为 true；
// - 消息在窗口还在前台时发：在后台的窗口里经 Playwright 输入、点击，页面的 document.hasFocus() 会变成 true（实测，
//   isFocused() 仍是 false），应用就以为你正看着这个对话。所以回放在要等的那一行之前停住（hold 故障，依据：只是推迟吐出，
//   不改内容），测试把窗口放到后台、前提断言都通过后才放行，顺序不靠时间：
//   - 一轮结束：single 的 result 之前停住，放行后应用照常等安静期再算一轮结束；
//   - 审批请求：perm-allow 的 can_use_tool 之前停住；
//   放到后台之后再断言一次那一行还没吐出（前提：hold 生效）；用例中途失败时 finally 里也放行，回放不会一直挂着；
// - 对话标题：对话列表里这一项的标题（ids.conversations.title）；
// - 应用内提示的文字按规格原文"有一个请求在等你回答"。
// 耗时：每个用例自己启动应用并登录，另有一轮结束的安静期，可能超过界面层 10 秒的预算。
import { expect, test } from 'vitest';
import type { Page } from 'playwright';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { launchMoor, loginMoor, startUiBackend } from '../../ui-kit/index.ts';
import type { MoorApp, StubCall } from '../../ui-kit/index.ts';
import {
  ATTRS,
  byAttr,
  expectReplayClean,
  expectToast,
  ids,
  isResult,
  lineOf,
  newChat,
  pendingRequests,
  recording,
  send,
  sessionSid,
  trackedReplay,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmitted,
  waitTurnEnd,
} from './chat-helpers.ts';
import type { Json, RpcSource, TrackedReplay } from './chat-helpers.ts';
import type { MoorClient } from '../../../../packages/client-core/src/index.ts';

/** 应用内提示的规格原文。 */
const WAITING_TEXT = '有一个请求在等你回答';

/** hold 故障的放行开关：until 交给回放，release 由测试调用（重复调用无妨）。 */
function holdGate(): { until: Promise<void>; release: () => void } {
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  return { until, release };
}

interface NotifyCtx {
  moor: MoorApp;
  w: Page;
  replay: TrackedReplay;
  rpcs: RpcSource;
  other(): Promise<MoorClient>;
}

/**
 * 启动后端和应用、登录，跑 body；finally 里先放行 hold（release，body 中途失败时回放也不会一直挂着），再关应用、关后端。
 * body 正常结束时检查回放没有出错。
 */
async function notifyScenario(scripts: ReplayScript[], notificationFails: boolean, release: () => void, body: (ctx: NotifyCtx) => Promise<void>): Promise<void> {
  const replay = trackedReplay(scripts);
  const be = await startUiBackend({ claude: replay.seq });
  let moor: MoorApp | undefined;
  let otherClient: MoorClient | undefined;
  try {
    moor = await launchMoor({ stubs: { openDialog: [be.caPath], notificationFails } });
    const app = moor;
    await loginMoor(app, be);
    // 关掉 Playwright 的焦点模拟：页面里的 document.hasFocus() 反映窗口真实的焦点
    const cdp = await app.app.context().newCDPSession(app.window);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
    await body({
      moor: app,
      w: app.window,
      replay,
      rpcs: (method) => be.gateway.rpcs.filter((r) => method === undefined || r.method === method).map((r) => ({ method: r.method, params: (r.params ?? {}) as Json })),
      async other() {
        otherClient ??= await be.connectOtherClient();
        return otherClient;
      },
    });
    expectReplayClean(replay);
  } finally {
    release();
    try {
      await moor?.close();
    } finally {
      await be.close();
    }
  }
}

/**
 * 让主窗口不在前台：在主进程里开一个测试自己的小窗口（about:blank）并让它获得焦点，断言主窗口 isFocused() 为 false、
 * 页面里 document.hasFocus() 为 false。
 * 不用最小化：Windows 上最小化后 isFocused() 仍是 true（实测），主进程据此判断时会以为窗口还在前台。
 */
async function sendToBackground(moor: MoorApp, w: Page): Promise<void> {
  await moor.app.evaluate(({ BrowserWindow }) => {
    const thief = new BrowserWindow({ width: 320, height: 240, show: true, title: 'moor-test-focus' });
    (globalThis as { __moorTestFocusWindow?: unknown }).__moorTestFocusWindow = thief;
    thief.focus();
  });
  const win = await moor.app.browserWindow(w);
  await expect
    .poll(
      async () => {
        const focused = await win.evaluate((bw) => bw.isFocused());
        const pageFocused = await w.evaluate(() => document.hasFocus());
        return !focused && !pageFocused ? 'ok' : `窗口没有放到后台：isFocused() ${focused}，document.hasFocus() ${pageFocused}`;
      },
      { timeout: UI_WAIT_MS },
    )
    .toBe('ok');
}

/** 关掉测试的小窗口，主窗口获得焦点，断言它回到了前台。 */
async function bringToForeground(moor: MoorApp, w: Page): Promise<void> {
  await moor.app.evaluate(() => {
    const g = globalThis as { __moorTestFocusWindow?: { isDestroyed(): boolean; destroy(): void } };
    if (g.__moorTestFocusWindow !== undefined && !g.__moorTestFocusWindow.isDestroyed()) g.__moorTestFocusWindow.destroy();
    g.__moorTestFocusWindow = undefined;
  });
  const win = await moor.app.browserWindow(w);
  await win.evaluate((bw) => {
    bw.show();
    bw.focus();
  });
  await expect
    .poll(
      async () => {
        const focused = await win.evaluate((bw) => bw.isFocused());
        const pageFocused = await w.evaluate(() => document.hasFocus());
        return focused && pageFocused ? 'ok' : `窗口没有回到前台：isFocused() ${focused}，document.hasFocus() ${pageFocused}`;
      },
      { timeout: UI_WAIT_MS },
    )
    .toBe('ok');
}

function callsNamed(calls: StubCall[], name: string): StubCall[] {
  return calls.filter((c) => c.name === name);
}

/** 测试的 tsconfig 不带 dom 库：页面里只用到 document.hasFocus。 */
declare const document: { hasFocus(): boolean };

test('通知 / 窗口不在前台时一轮结束', async () => {
  const gate = holdGate();
  const script = recording('single', (s) => [{ kind: 'hold', beforeLine: lineOf(s, isResult), until: gate.until }]);
  await notifyScenario([script], false, gate.release, async ({ moor, w, replay, rpcs }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const sid = await sessionSid(rpcs);
    // 回放停在 result 之前：把窗口放到后台，前提都成立后再放行
    await sendToBackground(moor, w);
    expect(replay.emitted.some((e) => isResult(e.obj)), '前提：窗口放到后台之前 result 不应吐出（hold 生效）').toBe(false);
    const from = (await moor.stubCalls()).length;
    gate.release();
    await waitEmitted(replay, isResult, ' result');

    // 发出一条系统通知，标题是这个对话的标题（对话列表里显示的）
    const item = byAttr(w, ids.conversations.item, ATTRS.sid, sid).first();
    await expect
      .poll(
        async () => {
          const shown = callsNamed((await moor.stubCalls()).slice(from), 'Notification.show');
          if (shown.length === 0) return '还没有发出系统通知';
          const title = ((await item.getByTestId(ids.conversations.title).first().textContent({ timeout: 1_000 })) ?? '').trim();
          const sent = (shown[0]!.args[0] as { title?: string }).title;
          return shown.length === 1 && title !== '' && sent === title ? 'ok' : `系统通知 ${JSON.stringify(shown)}，对话标题"${title}"`;
        },
        { timeout: UI_WAIT_MS },
      )
      .toBe('ok');

    await bringToForeground(moor, w);
    await waitTurnEnd(w);
  });
});

test('通知 / 系统通知发不出来', async () => {
  const isPermRequest = (o: Json): boolean => o.type === 'control_request' && o.request?.subtype === 'can_use_tool';
  const gate = holdGate();
  const script = recording('perm-allow', (s) => [{ kind: 'hold', beforeLine: lineOf(s, isPermRequest), until: gate.until }]);
  await notifyScenario([script], true, gate.release, async (ctx) => {
    const { moor, w, replay, rpcs } = ctx;
    await newChat(w, { permissionMode: 'default', planMode: false });
    await send(w, userInputText(script));
    const sid = await sessionSid(rpcs);
    // 回放停在审批请求之前：把窗口放到后台，前提都成立后再放行
    await sendToBackground(moor, w);
    expect(replay.emitted.some((e) => isPermRequest(e.obj)), '前提：窗口放到后台之前审批请求不应吐出（hold 生效）').toBe(false);
    const from = (await moor.stubCalls()).length;
    gate.release();
    await waitEmitted(replay, isPermRequest, '审批请求');
    const [published] = await pendingRequests(await ctx.other(), sid);
    const requestId = String(published!.request_id);

    // 试过发系统通知（stubs 让它报告失败），任务栏图标开始闪烁
    await expect
      .poll(
        async () => {
          const calls = (await moor.stubCalls()).slice(from);
          const tried = callsNamed(calls, 'Notification.show').length > 0;
          const flashing = callsNamed(calls, 'BrowserWindow.flashFrame').some((c) => c.args[0] === true);
          return tried && flashing ? 'ok' : `系统通知 ${tried ? '已试过' : '没试过'}，flashFrame(true) ${flashing ? '已调用' : '没调用'}：${JSON.stringify(calls)}`;
        },
        { timeout: UI_WAIT_MS },
      )
      .toBe('ok');

    // 窗口回到前台后，应用内显示"有一个请求在等你回答"
    await bringToForeground(moor, w);
    await expectToast(w, WAITING_TEXT, `应用内应提示"${WAITING_TEXT}"`);

    // 收尾：允许这一步，让这一轮照录制结束
    const card = byAttr(w, ids.cards.permission, ATTRS.requestId, requestId).first();
    await visible(card);
    await card.getByTestId(ids.cards.allow).click({ timeout: UI_WAIT_MS });
    await waitTurnEnd(w);
  });
});
