// 场景测试：session-idle-reclaim / 空闲的会话安静一段时间后休眠 里要用控制指令的两个场景：
// 「有活动时重新计时」（session.setModel）、「有后台任务时不休眠」的后半段（session.stopTask 让任务结束）。
// 依据：openspec/changes/p1a-session-interaction/specs/session-idle-reclaim/spec.md；design.md 决策 4、9、11。
// 这两个方法属于第 7 组（session-control），这个文件等第 7 组实现后再提交；内容原样从 idle.int.test.ts 移来。
//
// 关于"不早于"的断言：见 idle.int.test.ts 文件头（ARRIVAL_SLACK_MS 的理由相同）。
// 关于第一条消息之前的空档：见 idle.int.test.ts 文件头。会话刚打开时按规格就是空闲的，T 太短时可能在第一条消息之前
// 就休眠，所以 T 取 600 到 1000 毫秒，并在第一轮结束后用 expectAwakeThroughFirstTurn 显式断言前提。
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  isDormant,
  ok,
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

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 有活动时重新计时', () => {
  test('空闲不到 T 时调用 session.setModel：不在原来的时刻休眠，休眠时间不早于这次 setModel 之后 T', async () => {
    // T 比第一条消息之前的空档大得多（见文件头）
    const T = 1000;
    // controls：一轮之后依次 set_model、apply_flag_settings、set_permission_mode，再发一轮。
    // 这里只用到 set_model；之后休眠时结束 stdin，回放按录制的退出码退出。
    const seq = createReplaySpawnSequence([loadRecording('controls')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const arrivals = trackArrivals(client);
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'hello');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);

    await sleep(T / 2);
    // 前提：还没休眠
    expect(events(client, sid).some(isDormant())).toBe(false);
    const setAt = Date.now(); // 中转端收到 setModel（活动）一定晚于这个时刻
    expect(await ok(client, 'session.setModel', { sid, model: 'sonnet' })).toEqual({});

    const dormant = await waitForEvent(client, sid, isDormant(), { timeoutMs: 3000 });
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(arrivals.timeOf(sid, isDormant())).toBeGreaterThanOrEqual(setAt + T);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 空闲的会话安静一段时间后休眠 / 有后台任务时不休眠', () => {
  test('任务结束后再安静满 T，会话才休眠', async () => {
    // T 比第一条消息之前的空档大得多（见文件头）
    const T = 600;
    const seq = createReplaySpawnSequence([loadRecording('background-stop')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const arrivals = trackArrivals(client);
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run sleep 600 in the background');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    const taskId = events(client, sid).filter(isBackgroundTasks).at(-1)!.msg.tasks[0].task_id as string;

    await sleep(3 * T);
    expect(events(client, sid).some(isDormant())).toBe(false);

    // 让后台任务结束：录制里先停一个不存在的任务 ID，再停真的那个，之后 claude 报告空的后台任务集合
    expect(await ok(client, 'session.stopTask', { sid, taskId: 'deepsea-no-such-task' })).toEqual({});
    const stopAt = Date.now();
    expect(await ok(client, 'session.stopTask', { sid, taskId })).toEqual({});
    const emptied = await waitForEvent(client, sid, (e) => isBackgroundTasks(e) && Array.isArray(e.msg.tasks) && e.msg.tasks.length === 0);

    const dormant = await waitForEvent(client, sid, isDormant(), { timeoutMs: 3000 });
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(dormant.seq).toBeGreaterThan(emptied.seq);
    // 不早于任务结束（以及最后一次 stopTask）之后 T
    expect(arrivals.timeOf(sid, isDormant())).toBeGreaterThanOrEqual(stopAt + T);
    const lastBefore = events(client, sid).filter((e) => e.seq < dormant.seq).at(-1)!;
    const gap = arrivals.timeOf(sid, isDormant()) - arrivals.timeOf(sid, (e) => e.seq === lastBefore.seq);
    expect(gap).toBeGreaterThanOrEqual(T - ARRIVAL_SLACK_MS);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
