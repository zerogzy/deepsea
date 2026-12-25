// 场景测试：agent-session / 轮次的开始和结束
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md「轮次的开始和结束」；
// design.md 决策 6「轮次判定」（send、system/init 开始一轮，result 结束一轮）、决策 14（midturn、bg-after 录制）。
// 接口：session.list 的 state；休眠事件 {"type":"deepsea_session_state","state":"dormant","reason":"idle"}；
// session.interrupt 返回 {}。
//
// 用到的录制（packages/test-kit/recordings/README.md）：
// - midturn：SDK 依次写入 initialize → user → user。第一条 send 之后回放吐到前台 Bash 的工具调用为止，
//   停下等第二条用户消息；第二条到了才吐出唯一的 result。
// - bg-after：SDK 依次写入 initialize → user → user → interrupt。第一段：第一轮 → result → 后台任务完成 →
//   system/init（claude 自己开的一轮）→ result。第二段：第二轮 → result → 任务完成 → system/init → 停住，
//   等中断请求到了才吐出中断的回应和以 error_during_execution 结束的 result。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  controlRequestsGiven,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  getSession,
  initEvents,
  isDormant,
  isResult,
  ok,
  openSession,
  send,
  setup,
  subscribe,
  trackArrivals,
  waitForEvent,
  waitForResults,
  waitSession,
  waitUntil,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 同一条连接上两条事件的到达间隔近似中转端发出它们的间隔，留几毫秒余量（见 session-idle-reclaim/idle.int.test.ts 文件头）。 */
const ARRIVAL_SLACK_MS = 10;

/** claude 的 Bash 工具调用（assistant 消息里 name 为 Bash 的 tool_use）。 */
const isBashToolUse = (e: Ev): boolean =>
  e.msg?.type === 'assistant' &&
  Array.isArray(e.msg?.message?.content) &&
  e.msg.message.content.some((c: any) => c?.type === 'tool_use' && c?.name === 'Bash');

/** 录制里第 n 条（从 1 数）system/init 输出行之后的下一条输出行的文件行号。 */
function outLineAfterInit(script: ReplayScript, n: number): number {
  const outs = script.lines.filter((l) => l.dir === 'out');
  let seen = 0;
  for (let i = 0; i < outs.length; i++) {
    let o: any;
    try {
      o = JSON.parse(outs[i]!.line);
    } catch {
      continue;
    }
    if (o?.type === 'system' && o?.subtype === 'init' && ++seen === n) {
      const next = outs[i + 1];
      if (next === undefined) throw new Error(`${script.name}: no out line after init #${n}`);
      return next.fileLine;
    }
  }
  throw new Error(`${script.name}: recording has fewer than ${n} system/init lines`);
}

describe('agent-session / 轮次的开始和结束 / 一轮进行中再发一条消息', () => {
  test('一轮进行中又发一条：claude 合进同一轮只发一个 result；result 之后为 idle，再满 T 后休眠（dormant / idle）', async () => {
    // T 比第一条消息之前的空档（open → subscribe → send 几个本机 RPC）大得多，并用 expectAwakeThroughFirstTurn
    // 断言这个前提（见 session-idle-reclaim/idle.int.test.ts 文件头）。
    const T = 500;
    // 只有一份录制：中转端要是再启动 claude，那次启动以 1 退出并记进 seq.errors
    const seq = createReplaySpawnSequence([loadRecording('midturn')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const arrivals = trackArrivals(client);
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run sleep 8 in the foreground, then reply waited');

    // 前提：这一轮确实在进行（已经出现前台 Bash 的工具调用，还没有 result），状态为 running
    await waitForEvent(client, sid, isBashToolUse);
    expect(events(client, sid).filter(isResult)).toHaveLength(0);
    expect((await getSession(client, sid)).state).toBe('running');

    // 一轮进行中再发一条
    await send(client, sid, 'also reply extra');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    const result = events(client, sid).find(isResult)!;
    expect(result.msg.subtype).toBe('success');

    // result 之后状态为 idle（两条消息算一轮，不留下"还有一轮没结束"）
    expect((await getSession(client, sid)).state).toBe('idle');

    // 之后再没有活动，满 T 后休眠
    const dormant = await waitForEvent(client, sid, isDormant(), { timeoutMs: 3000 });
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    // 休眠不早于 result 之后 T（最后一次活动不早于 result）
    const gap = arrivals.timeOf(sid, isDormant()) - arrivals.timeOf(sid, (e) => e.seq === result.seq);
    expect(gap).toBeGreaterThanOrEqual(T - ARRIVAL_SLACK_MS);
    // 整个过程只有这一个 result
    expect(events(client, sid).filter(isResult)).toHaveLength(1);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect((await getSession(client, sid)).state).toBe('dormant');

    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 轮次的开始和结束 / claude 自己开的新一轮', () => {
  test('一轮结束时有后台任务，任务完成后 claude 发出 system/init 自己开一轮：init 到下一个 result 之间为 running，result 之后为 idle', async () => {
    // 回放默认不按录制的时间间隔等待，claude 自己开的那一轮会紧跟着吐完，来不及在 init 和 result 之间查状态。
    // 依据录制：这一轮在真实环境里 init 之后约 0.9 秒才有回复（bg-after 第 39 行 → 第 52 行）。这里在
    // 第一段第二条 system/init（claude 自己开的一轮）之后的下一行前停 DELAY，模拟这段间隔；只拉长间隔，内容不变。
    // 不用 timeScale：按录制节奏要等后台的 sleep 10，超出单个测试的时限。
    const DELAY = 1200;
    // 空闲时长比 DELAY 短：规格「running 的会话不按空闲时长休眠」，这一轮里不应休眠。
    // 比第一条消息之前的空档大得多，并用 expectAwakeThroughFirstTurn 断言前提。
    const T = 400;
    const base = loadRecording('bg-after');
    const script = withFaults(base, [{ kind: 'delay', beforeLine: outLineAfterInit(base, 2), ms: DELAY }], 'bg-after-slow-self-turn');
    const seq = createReplaySpawnSequence([script]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run sleep 10 in the background and reply started');

    // 等到 claude 自己开的一轮的初始化消息（第一条 init 属于用户发起的第一轮）
    await waitUntil(() => initEvents(client, sid).length >= 2, 3000, 'second system/init');
    // 前提：这条 init 在第一轮的 result 之后，下一个 result 还没到
    const selfInit = initEvents(client, sid)[1]!;
    const resultsSoFar = events(client, sid).filter(isResult);
    expect(resultsSoFar).toHaveLength(1);
    expect(resultsSoFar[0]!.seq).toBeLessThan(selfInit.seq);
    expectAwakeThroughFirstTurn(client, sid, seq);

    // 从这条初始化消息到下一个 result 之间为 running
    expect((await getSession(client, sid)).state).toBe('running');
    // 过了超过 T 的时间（还在 DELAY 之内）仍为 running，没有休眠
    await new Promise((r) => setTimeout(r, T + 200));
    expect(events(client, sid).filter(isResult)).toHaveLength(1);
    expect((await getSession(client, sid)).state).toBe('running');

    // 这一轮结束：result 之后为 idle
    await waitForResults(client, sid, 2, { timeoutMs: 3000 });
    const second = events(client, sid).filter(isResult)[1]!;
    expect(second.msg.subtype).toBe('success');
    expect(second.seq).toBeGreaterThan(selfInit.seq);
    expect(events(client, sid).filter((e) => e.seq < second.seq).some(isDormant())).toBe(false);
    // result 之后马上查（T 之内），应为 idle
    expect((await getSession(client, sid)).state).toBe('idle');

    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 轮次的开始和结束 / 中断 claude 自己开的一轮', () => {
  test('claude 自己开的一轮进行中调用 session.interrupt：返回 {}，claude 收到中断请求，这一轮以 result 结束，之后为 idle', async () => {
    // 默认回收时长（30 分钟），这个测试不涉及休眠
    const seq = createReplaySpawnSequence([loadRecording('bg-after')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);

    // 第一段：用户发起的一轮 + claude 自己开的一轮，各以 result 结束
    await send(client, sid, 'run sleep 10 in the background and reply started');
    await waitForResults(client, sid, 2);
    await waitSession(client, sid, (s) => s.state === 'idle');

    // 第二段：用户发起的一轮结束、任务完成后 claude 自己开一轮，录制停在它的 system/init 之后等中断
    await send(client, sid, 'again: run sleep 10 in the background and reply started');
    await waitUntil(() => initEvents(client, sid).length >= 4, 3000, 'fourth system/init');
    const selfInit = initEvents(client, sid)[3]!;
    // 前提：这条 init 在第二段用户那一轮的 result 之后，这一轮还没结束；状态为 running
    const resultsSoFar = events(client, sid).filter(isResult);
    expect(resultsSoFar).toHaveLength(3);
    expect(resultsSoFar[2]!.seq).toBeLessThan(selfInit.seq);
    expect((await getSession(client, sid)).state).toBe('running');
    const proc = seq.spawns[0]!.proc;
    expect(controlRequestsGiven(proc, 'interrupt')).toHaveLength(0);

    // 中断
    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    // claude 收到中断请求
    await waitUntil(() => controlRequestsGiven(proc, 'interrupt').length >= 1, 3000, 'interrupt delivered to claude');
    expect(controlRequestsGiven(proc, 'interrupt')).toHaveLength(1);
    // 这一轮以 result 结束，之后为 idle
    await waitForResults(client, sid, 4, { timeoutMs: 3000 });
    const last = events(client, sid).filter(isResult)[3]!;
    expect(last.seq).toBeGreaterThan(selfInit.seq);
    expect(last.msg.subtype).toBe('error_during_execution');
    expect((await getSession(client, sid)).state).toBe('idle');

    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
