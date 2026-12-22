// 对话收发场景测试（chat-*.ui.test.ts，p1c tasks 10.2）共用的步骤、等待和断言。
//
// - 后端：startUiBackend，claude 用 createReplaySpawnSequence 回放录制（一个用例开几次会话给几段录制）；
//   回放吐出的每一行都记下时间（Date.now()，在写给 SDK 之前记），用来断言"result 之后不早于 3 秒"这类时间关系：
//   记下的时间不晚于界面真正收到的时间，所以"隐藏时刻 − 记下的时间 ≥ 3 秒"对正确的实现一定成立；
// - 期望值一律从录制里读（回复文本、工具参数、花费、后台任务 ID……），不手抄；
// - 只按 ids.ts 找元素；连接状态文字用 agent-remote.ts 的 CONNECTION_STATE_TEXT；
// - 登录照 login.ui.test.ts：填 be.url、be.token，CA 经 stubs.openDialog 选 be.caPath；
// - 中转端收到的 RPC 看 be.gateway.rpcs；会话的 sid 取第一条 session.send 的参数。
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import type { Locator, Page } from 'playwright';
import type { MoorClient } from '../../../../packages/client-core/src/index.ts';
import { createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayFault, ReplayScript, ReplaySpawnSequence } from '../../../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import { launchMoor, startUiBackend } from '../../ui-kit/index.ts';
import type { LaunchOptions, MoorApp, UiBackend } from '../../ui-kit/index.ts';
import { ATTRS, ids } from '../../ui/ids.ts';

/** 等界面元素出现的期限：要比单个用例的 60 秒短很多。 */
export const UI_WAIT_MS = 15_000;
/** 断言"某件事没有发生"之前多等一会儿：若会发生（多发的 RPC），这段时间足够它发生。 */
export const SETTLE_MS = 1_500;
/** 规格「一轮结束」：result 之后安静满 3 秒才算结束。 */
export const TURN_QUIET_MS = 3_000;

// ---------- 录制 ----------

type Json = Record<string, any>;

/** 录制里的一行：文件行号、方向和解析后的对象。 */
export interface RecLine {
  fileLine: number;
  dir: 'in' | 'out' | 'err';
  obj: Json;
}

export function recLines(script: ReplayScript): RecLine[] {
  const out: RecLine[] = [];
  for (const l of script.lines) {
    try {
      const obj = JSON.parse(l.line) as unknown;
      if (typeof obj === 'object' && obj !== null) out.push({ fileLine: l.fileLine, dir: l.dir, obj: obj as Json });
    } catch {
      // 不是 JSON 的行（stderr）不用
    }
  }
  return out;
}

export function outs(script: ReplayScript): RecLine[] {
  return recLines(script).filter((l) => l.dir === 'out');
}

/** 录制里第 n 条（从 0 数）用户输入的正文：测试照录制原文发，和录制的场景一致。 */
export function userInputText(script: ReplayScript, n = 0): string {
  const users = recLines(script).filter((l) => l.dir === 'in' && l.obj.type === 'user');
  const u = users[n];
  if (u === undefined) throw new Error(`${script.name}: no user input #${n}`);
  return messageText(u.obj);
}

/** user 消息（stream-json 形状）的文字：content 是字符串时就是它，是块数组时拼起 text 块。 */
export function messageText(msg: unknown): string {
  const content = (msg as Json | undefined)?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('');
  return '';
}

/** 录制里的 result 消息，按出现顺序。 */
export function results(script: ReplayScript): RecLine[] {
  return outs(script).filter((l) => l.obj.type === 'result');
}

/** 录制里 assistant 消息的内容块（text、tool_use、thinking），按出现顺序。 */
export function assistantBlocks(script: ReplayScript, type: 'text' | 'tool_use' | 'thinking'): Array<Json & { fileLine: number }> {
  const blocks: Array<Json & { fileLine: number }> = [];
  for (const l of outs(script)) {
    if (l.obj.type !== 'assistant' || !Array.isArray(l.obj.message?.content)) continue;
    for (const b of l.obj.message.content as Json[]) if (b.type === type) blocks.push({ ...b, fileLine: l.fileLine });
  }
  return blocks;
}

/** 录制里 claude 发出的审批请求（control_request can_use_tool）。 */
export function permissionRequests(script: ReplayScript): RecLine[] {
  return outs(script).filter((l) => l.obj.type === 'control_request' && l.obj.request?.subtype === 'can_use_tool');
}

/** 录制里 background_tasks_changed 报告过的任务（任务 ID 和说明），只看 beforeLine 之前的行。 */
export function backgroundTasks(script: ReplayScript, beforeLine = Number.POSITIVE_INFINITY): Array<{ task_id: string; description: string }> {
  const seen = new Map<string, { task_id: string; description: string }>();
  for (const l of outs(script)) {
    if (l.fileLine >= beforeLine) break;
    if (l.obj.type !== 'system' || l.obj.subtype !== 'background_tasks_changed' || !Array.isArray(l.obj.tasks)) continue;
    for (const t of l.obj.tasks as Json[]) if (!seen.has(t.task_id)) seen.set(t.task_id, { task_id: String(t.task_id), description: String(t.description) });
  }
  return [...seen.values()];
}

/** 录制里第一条满足条件的 out 行的文件行号（注入故障用）。 */
export function lineOf(script: ReplayScript, match: (o: Json) => boolean, after = 0): number {
  const l = outs(script).find((x) => x.fileLine > after && match(x.obj));
  if (l === undefined) throw new Error(`${script.name}: no matching out line after ${after}`);
  return l.fileLine;
}

/** 金额按界面约定的写法：'$' + total_cost_usd.toFixed(4)。 */
export function costText(result: Json): string {
  const cost = result.total_cost_usd;
  if (typeof cost !== 'number') throw new Error('result has no total_cost_usd');
  return `$${cost.toFixed(4)}`;
}

// ---------- 后端和回放 ----------

/** 回放吐出的一行和吐出的时间。 */
export interface Emitted {
  at: number;
  obj: Json;
}

export interface TrackedReplay {
  seq: ReplaySpawnSequence;
  /** 所有假 claude 吐出的行，按时间顺序。 */
  emitted: Emitted[];
}

/** 按录制回放，记下每一行吐出的时间。 */
export function trackedReplay(scripts: ReplayScript[]): TrackedReplay {
  const emitted: Emitted[] = [];
  const seq = createReplaySpawnSequence(scripts, {
    onSpawn(proc) {
      // outputs.push 紧挨在写给 SDK 之前调用：在这里记时间
      const push = proc.outputs.push.bind(proc.outputs);
      proc.outputs.push = (...lines: string[]): number => {
        for (const line of lines) {
          try {
            emitted.push({ at: Date.now(), obj: JSON.parse(line) as Json });
          } catch {
            emitted.push({ at: Date.now(), obj: {} });
          }
        }
        return push(...lines);
      };
    },
  });
  return { seq, emitted };
}

/** 回放出的第一条满足条件的行；还没吐出时为 undefined。 */
export function findEmitted(replay: TrackedReplay, match: (o: Json) => boolean): Emitted | undefined {
  return replay.emitted.find((e) => match(e.obj));
}

/** 回放出的满足条件的所有行。 */
export function allEmitted(replay: TrackedReplay, match: (o: Json) => boolean): Emitted[] {
  return replay.emitted.filter((e) => match(e.obj));
}

/** 等回放吐出第 n 条（从 1 数）满足条件的行，返回它。 */
export async function waitEmittedNth(replay: TrackedReplay, n: number, match: (o: Json) => boolean, what: string): Promise<Emitted> {
  await expect.poll(() => (allEmitted(replay, match).length >= n ? 'ok' : `回放还没吐出第 ${n} 条${what}`), { timeout: UI_WAIT_MS }).toBe('ok');
  return allEmitted(replay, match)[n - 1]!;
}

/** 等回放吐出满足条件的行，返回它。 */
export async function waitEmitted(replay: TrackedReplay, match: (o: Json) => boolean, what: string, timeoutMs = UI_WAIT_MS): Promise<Emitted> {
  await expect.poll(() => (findEmitted(replay, match) === undefined ? `回放还没吐出${what}` : 'ok'), { timeout: timeoutMs }).toBe('ok');
  return findEmitted(replay, match)!;
}

/** 回放没有出错：SDK 按录制的顺序写入，启动次数没超出。 */
export function expectReplayClean(replay: TrackedReplay): void {
  expect(replay.seq.errors).toEqual([]);
  expect(replay.seq.spawns.flatMap((s) => s.proc.errors)).toEqual([]);
}

/** 带故障的录制：faults 的依据写在调用处。 */
export function recording(name: string, faults: (script: ReplayScript) => ReplayFault[] = () => []): ReplayScript {
  const script = loadRecording(name);
  const f = faults(script);
  return f.length === 0 ? script : withFaults(script, f, `${name}+faults`);
}

export interface ChatCtx {
  be: UiBackend;
  replay: TrackedReplay;
  moor: MoorApp;
  w: Page;
  /** 关掉应用（之后 moor 不能再用）；finally 里不会再关一次。 */
  closeApp(): Promise<void>;
  /** 第二个使用端（client-core），第一次调用时连上。 */
  other(): Promise<MoorClient>;
}

/**
 * 每个用例：启动后端（按 scripts 回放）和应用、登录到"已连接"，跑 body；finally 里先关应用再关后端。
 * body 正常结束时检查回放没有出错。
 */
export async function chatScenario(scripts: ReplayScript[], body: (ctx: ChatCtx) => Promise<void>, launch: Omit<LaunchOptions, 'stubs'> = {}): Promise<void> {
  const replay = trackedReplay(scripts);
  const be = await startUiBackend({ claude: replay.seq });
  let moor: MoorApp | undefined;
  let otherClient: MoorClient | undefined;
  try {
    moor = await launchMoor({ ...launch, stubs: { openDialog: [be.caPath] } });
    const app = moor;
    await login(app, be);
    await body({
      be,
      replay,
      moor: app,
      w: app.window,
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

/** 连续空白压成一个空格、去掉首尾空白：比较界面文字和录制文字时用。 */
export function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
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

// ---------- 步骤 ----------

/** 登录（照 login.ui.test.ts），等到"已连接"。 */
export async function login(moor: MoorApp, be: UiBackend): Promise<void> {
  const w = moor.window;
  await visible(w.getByTestId(ids.login.page));
  await w.getByTestId(ids.login.url).fill(be.url, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.token).fill(be.token, { timeout: UI_WAIT_MS });
  await w.getByTestId(ids.login.caPick).click({ timeout: UI_WAIT_MS });
  await expectText(w.getByTestId(ids.login.caPath), (t) => t.includes(be.caPath), `应显示选中的 CA 文件 ${be.caPath}`);
  await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
  await visible(w.getByTestId(ids.main.shell));
  await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
}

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

// ---------- RPC 记录 ----------

export interface Rpc {
  method: string;
  params: Json;
}

export function rpcs(be: UiBackend, method?: string): Rpc[] {
  return be.gateway.rpcs.filter((r) => method === undefined || r.method === method).map((r) => ({ method: r.method, params: (r.params ?? {}) as Json }));
}

/** 等中转端收到满足条件的 RPC，返回第一条。 */
export async function waitRpc(be: UiBackend, method: string, match: (p: Json) => boolean = () => true, what = method): Promise<Json> {
  await expect.poll(() => (rpcs(be, method).some((r) => match(r.params)) ? 'ok' : `中转端没有收到 ${what}`), { timeout: UI_WAIT_MS }).toBe('ok');
  return rpcs(be, method).find((r) => match(r.params))!.params;
}

/** 这个对话的会话 sid：第一条 session.send 的参数里的。 */
export async function sessionSid(be: UiBackend): Promise<string> {
  const p = await waitRpc(be, 'session.send');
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
