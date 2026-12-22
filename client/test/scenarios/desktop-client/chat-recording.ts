// 对话收发场景测试（chat-*.int.test.ts、chat-*.ui.test.ts）共用的录制读取和回放跟踪，不依赖 Playwright 和 Electron。
//
// - 期望值一律从录制里读（回复文本、工具参数、花费、后台任务 ID……），不手抄；
// - 回放吐出的每一行都记下时间（Date.now()，在写给 SDK 之前记），用来断言"result 之后不早于 3 秒"这类时间关系：
//   记下的时间不晚于使用端真正收到的时间，所以"界面或桥接的时刻 − 记下的时间 ≥ 3 秒"对正确的实现一定成立。
import { expect } from 'vitest';
import { createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayFault, ReplayScript, ReplaySpawnSequence } from '../../../../packages/test-kit/src/index.ts';

export type Json = Record<string, any>;

// ---------- 录制 ----------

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

/** 录制里 tool_use 对应的 tool_result 块（在 user 消息里）。 */
export function toolResultOf(script: ReplayScript, toolUseId: string): Json | undefined {
  return outs(script)
    .flatMap((l) => (l.obj.type === 'user' && Array.isArray(l.obj.message?.content) ? (l.obj.message.content as Json[]) : []))
    .find((b) => b.type === 'tool_result' && b.tool_use_id === toolUseId);
}

/** 录制里 claude 发出的审批请求（control_request can_use_tool）。 */
export function permissionRequests(script: ReplayScript): RecLine[] {
  return outs(script).filter((l) => l.obj.type === 'control_request' && l.obj.request?.subtype === 'can_use_tool');
}

/** 录制里唯一的审批请求的 request 部分。 */
export function recordedRequest(script: ReplayScript): Json {
  const reqs = permissionRequests(script);
  expect(reqs.length).toBe(1);
  return reqs[0]!.obj.request as Json;
}

/** 录制里 SDK 写入的某种控制请求，按顺序。 */
export function controlInputs(script: ReplayScript, subtype: string): Array<Json & { fileLine: number }> {
  return recLines(script)
    .filter((l) => l.dir === 'in' && l.obj.type === 'control_request' && l.obj.request?.subtype === subtype)
    .map((l) => ({ ...(l.obj.request as Json), fileLine: l.fileLine }));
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

/** 带故障的录制：faults 的依据写在调用处。 */
export function recording(name: string, faults: (script: ReplayScript) => ReplayFault[] = () => []): ReplayScript {
  const script = loadRecording(name);
  const f = faults(script);
  return f.length === 0 ? script : withFaults(script, f, `${name}+faults`);
}

/** 连续空白压成一个空格、去掉首尾空白：比较显示的文字和录制文字时用。 */
export function norm(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export const isResult = (o: Json): boolean => o.type === 'result';
export const isInit = (o: Json): boolean => o.type === 'system' && o.subtype === 'init';

// ---------- 回放跟踪 ----------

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
export async function waitEmittedNth(replay: TrackedReplay, n: number, match: (o: Json) => boolean, what: string, timeoutMs: number): Promise<Emitted> {
  await expect.poll(() => (allEmitted(replay, match).length >= n ? 'ok' : `回放还没吐出第 ${n} 条${what}`), { timeout: timeoutMs, interval: 20 }).toBe('ok');
  return allEmitted(replay, match)[n - 1]!;
}

/** 等回放吐出满足条件的行，返回它。 */
export async function waitEmitted(replay: TrackedReplay, match: (o: Json) => boolean, what: string, timeoutMs: number): Promise<Emitted> {
  return waitEmittedNth(replay, 1, match, what, timeoutMs);
}

/** 回放没有出错：SDK 按录制的顺序写入，启动次数没超出。 */
export function expectReplayClean(replay: TrackedReplay): void {
  expect(replay.seq.errors).toEqual([]);
  expect(replay.seq.spawns.flatMap((s) => s.proc.errors)).toEqual([]);
}

// ---------- RPC 记录 ----------

export interface Rpc {
  method: string;
  params: Json;
}

/** 本用例中转端收到的 RPC；给了 method 时只要这个方法的。 */
export type RpcSource = (method?: string) => Rpc[];

/** 等中转端收到满足条件的 RPC，返回第一条的参数。 */
export async function waitRpc(rpcs: RpcSource, method: string, timeoutMs: number, match: (p: Json) => boolean = () => true, what = method): Promise<Json> {
  await expect.poll(() => (rpcs(method).some((r) => match(r.params)) ? 'ok' : `中转端没有收到 ${what}`), { timeout: timeoutMs, interval: 20 }).toBe('ok');
  return rpcs(method).find((r) => match(r.params))!.params;
}
