// 场景测试：agent-session 里和休眠有关的场景：中断当前轮次 / 休眠时中断；关闭会话 / 关闭休眠的会话；
// 列出会话 / 列出会话（含 dormant）；同一个对话同时只有一个会话 / 打开一个已休眠的对话
// 依据：p1a-session-interaction 的 delta spec（agent-session）；design.md 决策 1（接上已有会话时忽略这次带的其他参数）、
// 决策 4（dormant 关闭时不需要结束进程）、决策 5（唤醒沿用会话当前的模型）、决策 11。
// 休眠靠把 reclaim.idleMs 配短触发（规格 session-idle-reclaim）。会话刚打开、还没发第一条消息时按规格就是空闲的，
// 满 idleMs 就会休眠；idleMs 太短时负载一高，open → subscribe → send 的空档就会超过它，会话在第一条消息之前
// 就休眠，之后的启动次数和状态都对不上。所以 idleMs 取 1000 毫秒，比这段空档（几个本机 RPC）大得多，
// 并在第一轮结束后用 expectAwakeThroughFirstTurn 显式断言前提。
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import type { ReplaySpawnSequence, TestConnection } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  claudeSessionIdOf,
  events,
  exited,
  expectAwakeThroughFirstTurn,
  expectNoReplayErrors,
  fakeFindConversation,
  getSession,
  isDelta,
  isDormant,
  isResult,
  listSessions,
  listed,
  ok,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';
import type { Ev } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const isEnded = (e: Ev): boolean => e.msg?.type === 'deepsea_session_state' && e.msg?.state === 'ended';

const IDLE_MS = 1000;

/** 订阅、跑一轮（断言这一轮结束前没休眠过、只启动过一次 claude）、等它因空闲休眠，返回休眠事件。 */
async function runUntilDormant(client: TestConnection, sid: string, seq: ReplaySpawnSequence): Promise<Ev> {
  await subscribe(client, sid, 0);
  await send(client, sid, 'remember 42');
  await waitForResults(client, sid, 1);
  expectAwakeThroughFirstTurn(client, sid, seq);
  return waitForEvent(client, sid, isDormant('idle'), { timeoutMs: 3000 });
}

describe('agent-session / 中断当前轮次 / 休眠时中断', () => {
  test('会话已休眠时调用 session.interrupt：RPC 成功，会话仍为 dormant，不启动 claude 进程', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    await runUntilDormant(client, sid, seq);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    expect(await ok(client, 'session.interrupt', { sid })).toEqual({});
    await sleep(200);
    expect((await getSession(client, sid)).state).toBe('dormant');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
  });
});

describe('agent-session / 关闭会话 / 关闭休眠的会话', () => {
  test('关闭一个已休眠的会话：RPC 成功，事件流追加 ended / closed，状态为 ended，期间不启动 claude 进程', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const { client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: IDLE_MS } });
    const sid = await openSession(client);
    const dormant = await runUntilDormant(client, sid, seq);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    expect(await ok(client, 'session.close', { sid })).toEqual({});
    const ended = await waitForEvent(client, sid, isEnded);
    expect(ended.msg).toEqual({ type: 'deepsea_session_state', state: 'ended', reason: 'closed' });
    expect(ended.seq).toBe(dormant.seq + 1);
    expect(await getSession(client, sid)).toEqual(listed(sid, 'ended', ended.seq));
    await sleep(200);
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
  });
});

describe('agent-session / 列出会话 / 列出会话', () => {
  test('一个空闲、一个正在回复、一个已休眠的会话：返回三个会话，状态分别为 idle、running、dormant，各带最新事件序号、claudeSessionId 和 pending', async () => {
    // 空闲时长取 1 秒：先让第一个会话休眠，再开另外两个；空闲的那个在 1 秒内列出来，还没到休眠的时候。
    // 正在回复的用 interrupt 录制（回复停在第一段增量之后），轮次进行中不休眠。
    const T = IDLE_MS;
    const seq = createReplaySpawnSequence([loadRecording('single'), loadRecording('single'), loadRecording('interrupt')]);
    const { agent, client } = await setup(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const dormantSid = await openSession(client);
    const dormant = await runUntilDormant(client, dormantSid, seq);

    const idleSid = await openSession(client);
    const runningSid = await openSession(client);
    await subscribe(client, idleSid, 0);
    await subscribe(client, runningSid, 0);
    await send(client, runningSid, 'count to 300');
    await waitForEvent(client, runningSid, isDelta);
    await send(client, idleSid, 'ping');
    await waitForResults(client, idleSid, 1);
    const idleDoneAt = Date.now();

    const sessions = await listSessions(client);
    // 前提：空闲会话列出时离它这一轮结束还不到 T
    expect(Date.now() - idleDoneAt).toBeLessThan(T);
    const lastSeq = (sid: string): number => events(client, sid).at(-1)!.seq;
    expect(sessions).toHaveLength(3);
    expect(sessions).toEqual(
      expect.arrayContaining([
        listed(dormantSid, 'dormant', dormant.seq),
        listed(idleSid, 'idle', lastSeq(idleSid)),
        listed(runningSid, 'running', lastSeq(runningSid)),
      ]),
    );
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 同一个对话同时只有一个会话 / 打开一个已休眠的对话', () => {
  test('A 已休眠，以 A 的 claudeSessionId 作为 resume、带另一个模型打开：返回 A 的 sid、attached 为 true；A 仍为 dormant，没有启动 claude；A 下次接上时用的仍是原来的模型', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1'), loadRecording('resume-2')]);
    const records = fakeFindConversation();
    const { agent, client } = await setup(cleanups, { claude: seq, findConversation: records.find, reclaim: { idleMs: IDLE_MS } });
    const a = await openSession(client, { model: 'haiku' });
    const idA = claudeSessionIdOf(a);
    // 会话记录已经在磁盘上（宿主机上由假实现代替）；规格没说接上已有会话前要不要查，认得它不影响结果
    records.known.add(idA);
    await runUntilDormant(client, a, seq);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');

    expect(await ok(client, 'session.open', { resume: idA, model: 'sonnet' })).toEqual({ sid: a, claudeSessionId: idA, attached: true });
    await sleep(200);
    expect(seq.spawns).toHaveLength(1);
    const sessions = await listSessions(client);
    expect(sessions.map((s) => s.sid)).toEqual([a]);
    expect(sessions[0]).toMatchObject({ state: 'dormant', claudeSessionId: idA });

    // 下次接上时用的仍是原来的模型
    const from = client.frames.length;
    await send(client, a, 'what number?');
    await waitForResults(client, a, 1, { from });
    expect(seq.spawns).toHaveLength(2);
    expect(argValue(seq.spawns[1]!.args, '--resume')).toBe(idA);
    expect(argValue(seq.spawns[1]!.args, '--model')).toBe('haiku');
    expect(events(client, a, from).filter(isResult)[0]!.msg.subtype).toBe('success');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
