// 对话收发的界面测试（chat-*.ui.test.ts，p1c design.md 决策 14）共用的步骤、等待和断言。
// 录制读取和回放跟踪在 chat-recording.ts（界面层和桥接集成层共用），这里一并导出。
//
// - 界面层只测界面上才看得到的：元素渲染出来了、能点能填、页面没报错；逻辑（ev 翻译、一轮结束的合成、参数映射）
//   在 chat-*.int.test.ts 里直接测桥接；
// - 不测登录、重启、断线的文件用 sharedChat()：一套后端加一个已登录的应用（startSharedUi），每个用例换自己的回放、
//   新建对话；需要自己的应用的用例用 chatScenario()；
// - 只按 ids.ts 找元素；连接状态文字用 agent-remote.ts 的 CONNECTION_STATE_TEXT；
// - 中转端收到的 RPC 用 ctx.rpcs（从本用例开始算）；会话的 sid 取第一条 session.send 的参数。
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect } from 'vitest';
import type { Locator, Page } from 'playwright';
import type { MoorClient } from '../../../../packages/client-core/src/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import { launchMoor, loginMoor, startSharedUi, startUiBackend } from '../../ui-kit/index.ts';
import type { LaunchOptions, MoorApp, SharedUi, UiBackend } from '../../ui-kit/index.ts';
import { ATTRS, ids } from '../../ui/ids.ts';
import { expectReplayClean, recording, trackedReplay, waitEmitted as waitEmittedWithin, waitEmittedNth as waitEmittedNthWithin, waitRpc as waitRpcWithin } from './chat-recording.ts';
import type { Emitted, Json, Rpc, RpcSource, TrackedReplay } from './chat-recording.ts';

export * from './chat-recording.ts';

/** 等界面元素出现的期限：要比单个用例的 60 秒短很多。 */
export const UI_WAIT_MS = 15_000;
/** 规格「一轮结束」：result 之后安静满 3 秒才算结束（应用用默认的安静期）。 */
export const TURN_QUIET_MS = 3_000;

// ---------- 后端和应用 ----------

export interface UiCtx {
  be: UiBackend;
  replay: TrackedReplay;
  w: Page;
  /** 本用例中转端收到的 RPC。 */
  rpcs: RpcSource;
  /** 第二个使用端（client-core，直连网关），第一次调用时连上。 */
  other(): Promise<MoorClient>;
}

export interface ChatCtx extends UiCtx {
  moor: MoorApp;
  /** 关掉应用（之后 moor 不能再用）；finally 里不会再关一次。 */
  closeApp(): Promise<void>;
}

/**
 * 用例自己的后端和应用：启动后端（按 scripts 回放）和应用、登录到"已连接"，跑 body；finally 里先关应用再关后端。
 * 测登录、重启、断线的用例用它。body 正常结束时检查回放没有出错。
 */
export async function chatScenario(scripts: ReplayScript[], body: (ctx: ChatCtx) => Promise<void>, launch: Omit<LaunchOptions, 'stubs'> = {}): Promise<void> {
  const replay = trackedReplay(scripts);
  const be = await startUiBackend({ claude: replay.seq });
  let moor: MoorApp | undefined;
  let otherClient: MoorClient | undefined;
  try {
    moor = await launchMoor({ ...launch, stubs: { openDialog: [be.caPath] } });
    const app = moor;
    await loginMoor(app, be);
    await body({
      be,
      replay,
      moor: app,
      w: app.window,
      rpcs: (method) => be.gateway.rpcs.filter((r) => method === undefined || r.method === method).map((r): Rpc => ({ method: r.method, params: (r.params ?? {}) as Json })),
      async closeApp() {
        moor = undefined;
        await app.close();
      },
      async other() {
        otherClient ??= await be.connectOtherClient();
        return otherClient;
      },
    });
    expectReplayClean(replay);
  } finally {
    try {
      if (moor !== undefined) await moor.close();
    } finally {
      await be.close();
    }
  }
}

/**
 * 同一个测试文件共用一套后端和一个已登录的应用（注册 beforeAll、afterAll）。返回的函数跑一个用例：
 * 换上 scripts 的回放（RPC 从这里算起），跑 body（body 自己新建对话），正常结束时检查回放没有出错。
 * 应用有页面错误时，afterAll 里关应用会报错。
 */
export function sharedChat(): (scripts: ReplayScript[], body: (ctx: UiCtx) => Promise<void>) => Promise<void> {
  let ui: SharedUi | undefined;
  let otherClient: MoorClient | undefined;
  beforeAll(async () => {
    // 起应用时的回放不会被用到：每个用例换成自己的
    ui = await startSharedUi({ claude: recording('single') });
  });
  afterAll(async () => {
    await ui?.close();
  });
  return async (scripts, body) => {
    const shared = ui!;
    const replay = trackedReplay(scripts);
    shared.beginCase(replay.seq);
    await body({
      be: shared.be,
      replay,
      w: shared.w,
      rpcs: (method) => shared.rpcs(method) as Rpc[],
      async other() {
        otherClient ??= await shared.be.connectOtherClient();
        return otherClient;
      },
    });
    expectReplayClean(replay);
  };
}

// ---------- 等待和断言 ----------

export async function visible(locator: Locator, timeoutMs = UI_WAIT_MS): Promise<void> {
  await locator.first().waitFor({ state: 'visible', timeout: timeoutMs });
}

export async function hidden(locator: Locator, timeoutMs = UI_WAIT_MS): Promise<void> {
  await locator.first().waitFor({ state: 'hidden', timeout: timeoutMs });
}

/** 等元素出现后，轮询它的文字直到满足条件。 */
export async function expectText(locator: Locator, check: (text: string) => boolean, what: string): Promise<void> {
  await visible(locator);
  await expect
    .poll(async () => {
      const text = (await locator.first().textContent({ timeout: 1_000 })) ?? '';
      return check(text) ? 'ok' : `${what}，实际是：${text}`;
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
}

/** 带某个 data-* 属性值的同类元素。 */
export function byAttr(scope: Page | Locator, testId: string, attr: string, value: string): Locator {
  return scope.locator(`[data-testid="${testId}"][${attr}=${JSON.stringify(value)}]`);
}

export async function expectConnectionState(w: Page, text: string): Promise<void> {
  await expectText(w.getByTestId(ids.main.connectionStatus), (t) => t.trim() === text, `连接状态应为"${text}"`);
}

/** 等元素的某个属性等于期望值。 */
export async function expectAttr(locator: Locator, attr: string, value: string): Promise<void> {
  await visible(locator);
  await expect
    .poll(async () => {
      const v = await locator.first().getAttribute(attr, { timeout: 1_000 });
      return v === value ? 'ok' : `${attr} 应为 ${value}，实际是 ${v}`;
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
}

/** 按钮不能再点：不存在，或者 disabled。 */
export async function expectNotClickable(button: Locator, what: string): Promise<void> {
  await expect
    .poll(async () => {
      const n = await button.count();
      if (n === 0) return 'ok';
      for (let i = 0; i < n; i++) if (!(await button.nth(i).isDisabled({ timeout: 1_000 }))) return `${what}仍然可以点`;
      return 'ok';
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
}

/** 等出现带这段文字的提示条（同时可能有别的提示条）。 */
export async function expectToast(w: Page, text: string, what: string): Promise<void> {
  await visible(w.getByTestId(ids.main.toast).filter({ hasText: text }), UI_WAIT_MS).catch(async (err: unknown) => {
    const shown = await w.getByTestId(ids.main.toast).allTextContents();
    throw new Error(`${what}，实际的提示条：${JSON.stringify(shown)}`, { cause: err });
  });
}

/** 等回放吐出满足条件的行（界面层的期限）。 */
export function waitEmitted(replay: TrackedReplay, match: (o: Json) => boolean, what: string): Promise<Emitted> {
  return waitEmittedWithin(replay, match, what, UI_WAIT_MS);
}

/** 等回放吐出第 n 条满足条件的行（界面层的期限）。 */
export function waitEmittedNth(replay: TrackedReplay, n: number, match: (o: Json) => boolean, what: string): Promise<Emitted> {
  return waitEmittedNthWithin(replay, n, match, what, UI_WAIT_MS);
}

/** 等中转端收到满足条件的 RPC（界面层的期限），返回第一条的参数。 */
export function waitRpc(rpcs: RpcSource, method: string, match: (p: Json) => boolean = () => true, what = method): Promise<Json> {
  return waitRpcWithin(rpcs, method, UI_WAIT_MS, match, what);
}

/** 这个对话的会话 sid：本用例第一条 session.send 的参数里的。 */
export async function sessionSid(rpcs: RpcSource): Promise<string> {
  const p = await waitRpc(rpcs, 'session.send');
  expect(typeof p.sid).toBe('string');
  return p.sid as string;
}

/** 用第二个使用端查会话当前待回答的请求（中转端发布时的原样）。等到至少有一个。 */
export async function pendingRequests(other: MoorClient, sid: string): Promise<Json[]> {
  let requests: Json[] = [];
  await expect
    .poll(async () => {
      requests = (await other.call('session.pendingRequests', { sid })).requests as unknown as Json[];
      return requests.length > 0 ? 'ok' : '会话没有待回答的请求';
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
  return requests;
}

// ---------- 步骤 ----------

export interface NewChatSettings {
  /** VM 上的工作目录，不给时留空（默认工作目录）。 */
  cwd?: string;
  model?: string;
  effort?: string;
  /** auto | default | bypassPermissions */
  permissionMode?: string;
  planMode?: boolean;
}

/** 点"新建对话"，按给定的设置填好（没给的项不动）。 */
export async function newChat(w: Page, settings: NewChatSettings = {}): Promise<void> {
  await w.getByTestId(ids.conversations.newButton).click({ timeout: UI_WAIT_MS });
  await visible(w.getByTestId(ids.composer.input));
  if (settings.cwd !== undefined) await w.getByTestId(ids.newChat.cwd).fill(settings.cwd, { timeout: UI_WAIT_MS });
  if (settings.model !== undefined) await w.getByTestId(ids.newChat.model).selectOption(settings.model, { timeout: UI_WAIT_MS });
  if (settings.effort !== undefined) await w.getByTestId(ids.newChat.effort).selectOption(settings.effort, { timeout: UI_WAIT_MS });
  if (settings.permissionMode !== undefined) await w.getByTestId(ids.newChat.permissionMode).selectOption(settings.permissionMode, { timeout: UI_WAIT_MS });
  if (settings.planMode !== undefined) await w.getByTestId(ids.newChat.planMode).setChecked(settings.planMode, { timeout: UI_WAIT_MS });
}

/** 在输入框里填好消息，点发送。 */
export async function send(w: Page, text: string): Promise<void> {
  await w.getByTestId(ids.composer.input).fill(text, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.composer.send).click({ timeout: UI_WAIT_MS });
}

/** 等这一轮结束：花费显示出来，停止按钮消失。 */
export async function waitTurnEnd(w: Page): Promise<void> {
  await visible(w.getByTestId(ids.messages.turnCost));
  await hidden(w.getByTestId(ids.composer.stop));
}

// ---------- 数据目录 ----------

/** 递归列出目录下的所有普通文件：跳过符号链接（用 lstat，不跟随）。 */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** 含有 needle 的文件（按字节搜 UTF-8 和 UTF-16LE 两种编码：Chromium 的存储有用 UTF-16 的）。 */
export function filesContaining(dir: string, needle: string): string[] {
  const needles = [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')];
  return listFiles(dir).filter((f) => {
    const bytes = readFileSync(f);
    return needles.some((n) => bytes.includes(n));
  });
}

export { ATTRS, CONNECTION_STATE_TEXT, ids };
