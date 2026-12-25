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
import type { DeepSeaClient } from '../../../../packages/client-core/src/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import { launchDeepSea, loginDeepSea, startSharedUi, startUiBackend } from '../../ui-kit/index.ts';
import type { LaunchOptions, DeepSeaApp, SharedUi, UiBackend, UiBackendOptions } from '../../ui-kit/index.ts';
import { ATTRS, ids } from '../../ui/ids.ts';
import { expectReplayClean, norm, recording, trackedReplay, waitEmitted as waitEmittedWithin, waitEmittedNth as waitEmittedNthWithin, waitRpc as waitRpcWithin } from './chat-recording.ts';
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
  /** 应用（主进程里换文件选择框、保存框时用：deepsea.app.evaluate）。 */
  deepsea: DeepSeaApp;
  w: Page;
  /** 应用的数据目录（DEEPSEA_USERDATA）。 */
  userData: string;
  /** 本用例中转端收到的 RPC。 */
  rpcs: RpcSource;
  /** 第二个使用端（client-core，直连网关），第一次调用时连上。 */
  other(): Promise<DeepSeaClient>;
}

export interface ChatCtx extends UiCtx {
  deepsea: DeepSeaApp;
  /** 关掉应用（之后 deepsea 不能再用）；finally 里不会再关一次。 */
  closeApp(): Promise<void>;
  /**
   * 重启应用：当前的应用还开着时先关掉，再用同一个数据目录启动，等到"已连接"（保存的登录信息自动连接，不再登录）。
   * 返回新的应用（ctx.deepsea、ctx.w 仍是第一次启动的那个）；finally 里关掉最后一次启动的。
   */
  relaunch(): Promise<DeepSeaApp>;
}

/**
 * 用例自己的后端和应用：启动后端（按 scripts 回放）和应用、登录到"已连接"，跑 body；finally 里先关应用再关后端。
 * 测登录、重启、断线的用例用它。body 正常结束时检查回放没有出错。backend 是后端的其他选项（例如中转端的 eventBufferSize）。
 */
export async function chatScenario(
  scripts: ReplayScript[],
  body: (ctx: ChatCtx) => Promise<void>,
  launch: Omit<LaunchOptions, 'stubs'> = {},
  backend: Omit<UiBackendOptions, 'claude'> = {},
): Promise<void> {
  const replay = trackedReplay(scripts);
  const be = await startUiBackend({ ...backend, claude: replay.seq });
  let deepsea: DeepSeaApp | undefined;
  let otherClient: DeepSeaClient | undefined;
  try {
    deepsea = await launchDeepSea({ ...launch, stubs: { openDialog: [be.caPath] } });
    const app = deepsea;
    await loginDeepSea(app, be);
    await body({
      be,
      replay,
      deepsea: app,
      w: app.window,
      userData: app.userData,
      rpcs: (method) => be.manager.rpcs.filter((r) => method === undefined || r.method === method).map((r): Rpc => ({ method: r.method, params: (r.params ?? {}) as Json })),
      async closeApp() {
        deepsea = undefined;
        await app.close();
      },
      async relaunch() {
        const open = deepsea;
        deepsea = undefined;
        if (open !== undefined) await open.close();
        deepsea = await launchDeepSea({ ...launch, userData: app.userData, stubs: { openDialog: [be.caPath] } });
        await visible(deepsea.window.getByTestId(ids.main.shell));
        await expectConnectionState(deepsea.window, CONNECTION_STATE_TEXT.connected);
        return deepsea;
      },
      async other() {
        otherClient ??= await be.connectOtherClient();
        return otherClient;
      },
    });
    expectReplayClean(replay);
  } finally {
    try {
      if (deepsea !== undefined) await deepsea.close();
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
export function sharedChat(backend: Omit<UiBackendOptions, 'claude'> = {}): (scripts: ReplayScript[], body: (ctx: UiCtx) => Promise<void>) => Promise<void> {
  let ui: SharedUi | undefined;
  let otherClient: DeepSeaClient | undefined;
  beforeAll(async () => {
    // 起应用时的回放不会被用到：每个用例换成自己的；backend 是后端的其他选项，整个文件共用
    ui = await startSharedUi({ ...backend, claude: recording('single') });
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
      deepsea: shared.deepsea,
      w: shared.w,
      userData: shared.deepsea.userData,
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

/**
 * 回放 hold 故障的放行开关：until 交给 { kind: 'hold', beforeLine, until }，测试在前提都成立后调用 release。
 * 用例中途失败时也要放行（body 里 try/finally），回放才不会一直挂着；重复调用 release 无妨。
 */
export function holdGate(): { until: Promise<void>; release: () => void } {
  let release!: () => void;
  const until = new Promise<void>((r) => (release = r));
  return { until, release };
}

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

/** 同一个 testid 的各元素显示的文字（压掉多余空白，去掉空的），按顺序。 */
export async function shownTexts(scope: Page | Locator, testId: string): Promise<string[]> {
  return (await scope.getByTestId(testId).allTextContents()).map(norm).filter((t) => t !== '');
}

/** 等同一个 testid 的各元素显示的文字（见 shownTexts）正好是 expected。 */
export async function expectShownTexts(scope: Page | Locator, testId: string, expected: string[], what: string): Promise<void> {
  const want = expected.map(norm);
  await expect
    .poll(async () => {
      const got = await shownTexts(scope, testId);
      return JSON.stringify(got) === JSON.stringify(want) ? 'ok' : `${what}应为 ${JSON.stringify(want)}，实际是 ${JSON.stringify(got)}`;
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
}

/**
 * 等同一个 testid 的元素正好有 expected.length 个，第 i 个的文字包含 expected[i]（都压掉多余空白）。
 * 用户消息用它：元素里除了正文还有发送时间。
 */
export async function expectShownContaining(scope: Page | Locator, testId: string, expected: string[], what: string): Promise<void> {
  const want = expected.map(norm);
  await expect
    .poll(async () => {
      const got = (await scope.getByTestId(testId).allTextContents()).map(norm);
      return got.length === want.length && got.every((t, i) => t.includes(want[i]!)) ? 'ok' : `${what}应依次包含 ${JSON.stringify(want)}，实际是 ${JSON.stringify(got)}`;
    }, { timeout: UI_WAIT_MS })
    .toBe('ok');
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
export async function pendingRequests(other: DeepSeaClient, sid: string): Promise<Json[]> {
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

/**
 * 斜杠命令「不发给 claude」的同步点（第 1 轮审查 T1）：命令之后再发一条普通消息 text，等这一轮结束，
 * 然后断言中转端只收到这一条 session.send、只有一次 session.open，消息里没有 commands 里的任何一条。
 * 面板一出现就查 session.send 挡不住「先异步 session.open 再 send」的错误实现；这一轮从发出到结束（含 3 秒安静期）
 * 要经网关往返多次，命令那条 send 如果发了，一定早于这一轮结束到达。
 */
export async function expectCommandsNotSent(
  w: Page,
  rpcs: (method: string) => Array<{ params: Record<string, unknown> }>,
  text: string,
  commands: string[],
): Promise<void> {
  await send(w, text);
  await waitTurnEnd(w);
  const sends = rpcs('session.send').map((r) => JSON.stringify(r.params.message));
  expect(sends.length, `只应有普通消息那一条 session.send，实际：${JSON.stringify(sends)}`).toBe(1);
  expect(sends[0]).toContain(JSON.stringify(text).slice(1, -1));
  for (const cmd of commands) expect(sends[0], `${cmd} 不应发给 claude`).not.toContain(cmd);
  expect(rpcs('session.open').length, '只应为普通消息开一次会话').toBe(1);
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

/**
 * 应用运行时 Chromium 锁着、读会 EBUSY 的文件（相对数据目录）：LevelDB 的锁文件，Chromium 自己建、DeepSea 的代码不写，
 * 内容总是空的。只有这几个、而且大小为 0 时才跳过；别的文件读不了一律报错。
 */
const CHROMIUM_LOCKED_FILES: readonly string[] = [path.join('Local Storage', 'leveldb', 'LOCK'), path.join('Session Storage', 'LOCK')];

/**
 * 含有 needle 的文件（按字节搜 UTF-8 和 UTF-16LE 两种编码：Chromium 的存储有用 UTF-16 的）。
 * dir 是正在运行的应用的数据目录时，CHROMIUM_LOCKED_FILES 里的空锁文件读不了，跳过；其他读不了的文件报错（带路径）。
 */
export function filesContaining(dir: string, needle: string): string[] {
  const needles = [Buffer.from(needle, 'utf8'), Buffer.from(needle, 'utf16le')];
  return listFiles(dir).filter((f) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(f);
    } catch (e) {
      const rel = path.relative(dir, f);
      if ((e as NodeJS.ErrnoException).code === 'EBUSY' && CHROMIUM_LOCKED_FILES.includes(rel) && lstatSync(f).size === 0) return false;
      throw new Error(`读不了 ${rel}：${(e as Error).message}`);
    }
    return needles.some((n) => bytes.includes(n));
  });
}

export { ATTRS, CONNECTION_STATE_TEXT, ids };
