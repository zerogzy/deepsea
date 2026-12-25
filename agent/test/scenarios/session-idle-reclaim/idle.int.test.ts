// 场景测试：session-idle-reclaim / 空闲的会话安静一段时间后休眠；回收时长可以配置（空闲时长为 0）
// 依据：openspec/changes/p1a-session-interaction/specs/session-idle-reclaim/spec.md；design.md 决策 4（活动时间、
// 后台任务集合、回收步骤）、决策 9（reclaim 配置，0 表示永不）、决策 11（时长用几十到几百毫秒，只断言下限）。
// 接口：AgentOptions.reclaim（TestAgent 透传）；休眠事件 {"type":"deepsea_session_state","state":"dormant","reason":"idle"}。
//
// 关于"不早于"的断言：
// - 以测试自己发出 RPC 之前的时刻为起点时，这个时刻一定早于中转端收到它（活动发生），下限是严格的；
// - 以某条事件的到达时刻为起点时，只能拿同一条连接上两条事件的到达间隔近似中转端发出它们的间隔。
//   同一条连接上的帧按顺序到达，但前一条在路上可能多耽搁一点，间隔会偏小几毫秒；计时器本身也可能
//   比 Date.now() 早触发 1 毫秒。所以这种断言留 ARRIVAL_SLACK_MS 的余量（远小于配置的时长，"马上休眠"
//   之类的错误仍然会失败）。
// 「有活动时重新计时」和「有后台任务时不休眠」的后半段要用第 7 组的控制指令，在 idle-controls.int.test.ts。
//
// 关于第一条消息之前的空档：会话刚打开、还没发第一条消息时按规格就是空闲的，离"最后一次活动"（打开会话）满 T
// 就会休眠。T 只有一两百毫秒时，负载一高 open → subscribe → send 的间隔就可能超过它，测试的前提就不成立了。
// 所以这里的 T 取几百到 1000 毫秒，比这段空档（几个本机 RPC）大得多；并且在第一轮结束后用
// expectAwakeThroughFirstTurn 显式断言前提（第一轮结束前没休眠过、只启动过一次 claude）。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  events,
  exited,
  expectNoReplayErrors,
  getSession,
  isDormant,
  isResult,
  expectAwakeThroughFirstTurn,
  listed,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  trackArrivals,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const ARRIVAL_SLACK_MS = 10;
const isBackgroundTasks = (e: Ev): boolean => e.msg?.type === 'system' && e.msg?.subtype === 'background_tasks_changed';

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 空闲满时长后休眠', () => {
  test('一轮结束后再没有活动：claude 进程退出，出现 dormant / idle，时间不早于这一轮最后一条事件之后 T；session.list 里为 dormant', async () => {
    const T = 1000;
    // 只有一份录制：中转端要是再启动 claude，那次启动以 1 退出并记进 seq.errors
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const arrivals = trackArrivals(client);
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);

    const dormant = await waitForEvent(client, sid, isDormant(), { timeoutMs: 3000 });
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });

    // 这一轮最后一条事件：休眠事件之前的那一条（result 之后 claude 还会报告一次 session_state_changed）
    const evs = events(client, sid);
    const lastOfTurn = evs.filter((e) => e.seq < dormant.seq).at(-1)!;
    expect(evs.filter(isResult).every((r) => r.seq <= lastOfTurn.seq)).toBe(true);
    const gap = arrivals.timeOf(sid, isDormant()) - arrivals.timeOf(sid, (e) => e.seq === lastOfTurn.seq);
    expect(gap).toBeGreaterThanOrEqual(T - ARRIVAL_SLACK_MS);

    // claude 进程已退出；列表里为 dormant，lastSeq 是休眠事件的序号
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect(await getSession(client, sid)).toEqual(listed(sid, 'dormant', dormant.seq));
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 有订阅者照样休眠', () => {
  test('一个使用端一直订阅着：满 T 后照样休眠，订阅者收到休眠事件，订阅不断开（之后的事件不用重新订阅也能收到）', async () => {
    const T = 1000;
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);

    const dormant = await waitForEvent(client, sid, isDormant(), { timeoutMs: 3000 });
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(client.isOpen).toBe(true);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    // 订阅没有断开：不重新订阅，接上之后这一轮的事件照样送到这个使用端
    const from = client.frames.length;
    await send(client, sid, 'what number?');
    await waitForResults(client, sid, 1, { from });
    expect(events(client, sid, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 轮次进行中不休眠', () => {
  test('一轮进行中有一段超过 T 的时间没有事件：不休眠，claude 进程不退出，这一轮照常结束', async () => {
    // T 比第一条消息之前的空档大得多（见文件头），安静期取 2.5T，整个测试仍在默认的 5 秒之内。
    const T = 600;
    const SILENCE = 2.5 * T;
    // 依据：模拟"claude 长时间思考、不出事件"。在 single 的 assistant 消息之前停 SILENCE，
    // 这时增量已经发出一条，这一轮确实在进行中。
    const base = loadRecording('single');
    const assistantLine = base.lines.find((l) => l.dir === 'out' && JSON.parse(l.line).type === 'assistant')!.fileLine;
    const script = withFaults(base, [{ kind: 'delay', beforeLine: assistantLine, ms: SILENCE }], 'single-long-silence');
    const seq = createReplaySpawnSequence([script]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    const sentAt = Date.now();
    await send(client, sid, 'ping');

    await waitForResults(client, sid, 1, { timeoutMs: 4000 });
    // 前提：这一轮里确实有超过 T 的安静期
    expect(Date.now() - sentAt).toBeGreaterThan(SILENCE);
    expectAwakeThroughFirstTurn(client, sid, seq);
    // 结果到达时 claude 进程还在，期间没有休眠事件
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    const evs = events(client, sid);
    const result = evs.find(isResult)!;
    expect(result.msg.subtype).toBe('success');
    expect(evs.filter((e) => e.seq < result.seq).some(isDormant())).toBe(false);
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 有后台任务时不休眠', () => {
  test('一轮结束时 claude 还有一个后台任务在跑：过了远超 T 的时间仍不休眠，claude 进程不退出', async () => {
    // T 比第一条消息之前的空档大得多（见文件头）
    const T = 600;
    // background-stop：这一轮里 claude 后台跑 sleep 600（background_tasks_changed 带这个任务），result 时任务还在跑
    const seq = createReplaySpawnSequence([loadRecording('background-stop')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run sleep 600 in the background');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    // 前提：确实报告了一个在跑的后台任务
    const tasks = events(client, sid).filter(isBackgroundTasks);
    expect(tasks.at(-1)!.msg.tasks).toHaveLength(1);

    await sleep(3 * T);
    expect(events(client, sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect((await getSession(client, sid)).state).toBe('idle');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

});

describe('session-idle-reclaim / 回收时长可以配置 / 空闲时长为 0', () => {
  test('空闲时长配置为 0，一轮结束后一直没有活动：会话一直不休眠', async () => {
    const seq = createReplaySpawnSequence([loadRecording('single')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: 0 } });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'ping');
    await waitForResults(client, sid, 1);

    await sleep(800);
    expect(events(client, sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect((await getSession(client, sid)).state).toBe('idle');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
