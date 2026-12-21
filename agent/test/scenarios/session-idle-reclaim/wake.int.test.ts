// 场景测试：session-idle-reclaim / 休眠的会话收到消息时自动接上
// 依据：openspec/changes/p1a-session-interaction/specs/session-idle-reclaim/spec.md；design.md 决策 4（回收进行中收到 send：
// 消息进新队列，旧进程退出后立即以 resume 启动新进程）、决策 5（唤醒带 resume、cwd 和当前的 model、effort、permissionMode，
// 序号接着编）、决策 11（resume-1、resume-2 的启动序列；SDK 把参数写成 --name=<值>）。
//
// 关于第一条消息之前的空档：会话刚打开、还没发第一条消息时按规格就是空闲的，满 idleMs 就会休眠，接着第一条消息
// 就会以 resume 启动第二个进程，启动序列和测试的前提都对不上。所以 idleMs 取 500–1000 毫秒，比这段空档
// （几个本机 RPC）大得多，并在第一轮结束后用 expectAwakeThroughFirstTurn 显式断言前提。
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording, withFaults } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  claudeSessionIdOf,
  events,
  expectConsecutive,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  getSession,
  initEvents,
  isDormant,
  isResult,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-idle-reclaim / 休眠的会话收到消息时自动接上 / 休眠后发消息', () => {
  test('向已休眠的会话发消息：RPC 成功；启动新的 claude 进程以 --resume 接续这个对话，沿用 model、effort、permissionMode；序号接着休眠事件往后编，这一轮以 result 结束', async () => {
    const T = 1000;
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client, { model: 'haiku', effort: 'low', permissionMode: 'default' });
    const conversation = claudeSessionIdOf(sid);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    const dormant = await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'first claude exit');
    // 前提：休眠期间没有启动新进程
    expect(seq.spawns).toHaveLength(1);
    expect((await getSession(client, sid)).state).toBe('dormant');

    const from = client.frames.length;
    await send(client, sid, 'what number?');
    await waitUntil(() => seq.spawns.length >= 2, 3000, 'second claude spawn');
    const args = seq.spawns[1]!.args;
    expect(argValue(args, '--resume')).toBe(conversation);
    expect(argValue(args, '--session-id')).toBeUndefined();
    expect(argValue(args, '--model')).toBe('haiku');
    expect(argValue(args, '--effort')).toBe('low');
    expect(argValue(args, '--permission-mode')).toBe('default');

    await waitForResults(client, sid, 1, { from });
    const after = events(client, sid, from);
    expect(after[0]!.seq).toBe(dormant.seq + 1);
    expect(after.filter(isResult)[0]!.msg.subtype).toBe('success');
    // 新进程报告的对话 ID 不变
    expect(initEvents(client, sid, from).map((e) => e.msg.session_id)).toEqual([conversation]);
    // 整个事件流（休眠前、休眠事件、接上后）序号连续，sid 不变
    expectConsecutive(events(client, sid), 1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 休眠的会话收到消息时自动接上 / 休眠后从头订阅', () => {
  test('以 afterSeq 0 订阅一个已休眠、事件都在保留范围内的会话：依次收到休眠前的全部事件和休眠事件，序号连续', async () => {
    const T = 1000;
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { gw, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    const dormant = await waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
    const before = events(client, sid);

    const late = await gw.connectClient(CLIENT);
    await subscribe(late, sid, 0);
    await waitForEvent(late, sid, isDormant());
    await sleep(100);
    const replayed = events(late, sid);
    expectConsecutive(replayed, 1);
    expect(replayed).toEqual(before);
    expect(replayed.at(-1)).toEqual(dormant);
    expect(seq.errors).toEqual([]);
  });
});

describe('session-idle-reclaim / 休眠的会话收到消息时自动接上 / 回收进行中收到消息', () => {
  test('正在因空闲被回收、旧进程还没退出时发消息：RPC 成功；旧进程退出后才启动新进程，任何时刻最多一个 claude 进程；这一轮正常回复', async () => {
    // T 比第一条消息之前的空档大得多；result 之后 EXIT_DELAY / 2 发消息，这时离回收开始（result 之后 T）
    // 和离旧进程退出（result 之后 EXIT_DELAY）都还有 700 毫秒。
    const T = 500;
    const EXIT_DELAY = 2400;
    // 依据：模拟"claude 收到 stdin 结束后过一会儿才退出"。在 resume-1 最后一条输出（result 之后的
    // session_state_changed）之前停 EXIT_DELAY：回放先吐完 result，回收在 result 之后 T 开始、结束 stdin，
    // 旧进程要到 result 之后 EXIT_DELAY 才吐出最后一行并退出。测试在这段时间中间发消息。
    // closeTimeoutMs 留默认（5000），大于 EXIT_DELAY，回收不会提前强制关闭。
    const base = loadRecording('resume-1');
    const outs = base.lines.filter((l) => l.dir === 'out');
    const lastOut = outs.at(-1)!;
    expect(JSON.parse(outs.at(-2)!.line).type).toBe('result');
    const script = withFaults(base, [{ kind: 'delay', beforeLine: lastOut.fileLine, ms: EXIT_DELAY }], 'resume-1-slow-exit');
    // 每次启动时记下：此前启动的进程是不是都已退出
    const overlaps: boolean[] = [];
    const seq = createReplaySpawnSequence([script, loadRecording('resume-2')], {
      onSpawn: () => overlaps.push(seq.spawns.slice(0, -1).some((s) => !exited(s.proc))),
    });
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const sid = await openSession(client);
    const conversation = claudeSessionIdOf(sid);
    await subscribe(client, sid, 0);
    await send(client, sid, 'remember 42');
    await waitForResults(client, sid, 1);
    expectAwakeThroughFirstTurn(client, sid, seq);
    const resultAt = Date.now();

    // result 之后 T 已过（回收已开始），旧进程还要到 result 之后 EXIT_DELAY 才退出
    await sleep(EXIT_DELAY / 2);
    // 前提：旧进程确实还没退出
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect(Date.now() - resultAt).toBeGreaterThan(T);
    await send(client, sid, 'what number?');

    await waitForResults(client, sid, 2, { timeoutMs: 4000 });
    expect(seq.spawns).toHaveLength(2);
    expect(overlaps).toEqual([false, false]);
    expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(conversation);
    const evs = events(client, sid);
    expect(evs.filter(isResult).map((e) => e.msg.subtype)).toEqual(['success', 'success']);
    expectConsecutive(evs, 1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
