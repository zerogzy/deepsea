// 场景测试：agent-session / 已结束的会话最多保留 16 个 / 第 17 个会话结束
// 依据：specs/agent-session/spec.md「已结束的会话最多保留 16 个」；design.md 决策 8（关闭、结束事件）、
// 决策 9（已结束的会话最多保留 16 个、补发）。结束事件的 reason：关闭为 'closed'（同 interrupt-close 场景测试）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  events,
  expectConsecutive,
  expectNoReplayErrors,
  fails,
  isDeepSea,
  isResult,
  listSessions,
  listed,
  ok,
  openSession,
  send,
  setup,
  subscribe,
  userMessage,
  waitForEvent,
  waitSession,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const KEPT = 16;

describe('agent-session / 已结束的会话最多保留 16 个 / 第 17 个会话结束', () => {
  test('已有 16 个已结束会话和 1 个空闲会话时再关闭一个：最早结束的被释放，其余不受影响', async () => {
    // 本场景要开 18 个会话、轮询状态，帧数远超使用端默认限速（design.md 决策 11，限速不是本场景要测的），所以调高帧数额度
    const { gw, agent, client } = await setup(
      cleanups,
      { claude: loadRecording('single') },
      { limits: { client: { framesBurst: 100_000, framesPerSec: 100_000 } } },
    );

    // 16 个先后结束的会话：每个先完成一轮对话（让缓冲里有对话事件），再关闭。按关闭顺序记录。
    const ended: string[] = [];
    const lastSeqOf = new Map<string, number>();
    for (let i = 0; i < KEPT; i++) {
      const sid = await openSession(client);
      await send(client, sid, `ping ${i}`);
      const afterTurn = await waitSession(client, sid, (s) => s.state === 'idle' && s.lastSeq > 0, 10_000);
      expect(await ok(client, 'session.close', { sid })).toEqual({});
      const s = await waitSession(client, sid, (x) => x.state === 'ended', 10_000);
      // 结束事件追加在对话事件之后
      expect(s.lastSeq).toBe(afterTurn.lastSeq + 1);
      lastSeqOf.set(sid, s.lastSeq);
      ended.push(sid);
    }
    const oldest = ended[0]!;

    // 1 个空闲会话（完成过一轮，回到 idle）
    const idle = await openSession(client);
    await send(client, idle, 'idle ping');
    const idleBefore = await waitSession(client, idle, (s) => s.state === 'idle' && s.lastSeq > 0, 10_000);

    // 第 17 个要结束的会话，同样先完成一轮
    const last = await openSession(client);
    await send(client, last, 'last ping');
    const lastTurn = await waitSession(client, last, (s) => s.state === 'idle' && s.lastSeq > 0, 10_000);

    // 前提：16 个已结束的会话都在列表里、状态为 ended；空闲会话和第 17 个都是 idle；共 18 个
    const before = await listSessions(client);
    expect(before).toHaveLength(KEPT + 2);
    for (const sid of ended) {
      expect(before.find((s) => s.sid === sid)).toEqual(listed(sid, 'ended', lastSeqOf.get(sid)!));
    }
    expect(before.find((s) => s.sid === idle)).toEqual(idleBefore);
    expect(before.find((s) => s.sid === last)).toEqual(lastTurn);
    expect(before.filter((s) => s.state === 'ended')).toHaveLength(KEPT);
    // 前提：释放前，最早结束的会话仍能访问（关闭过的会话发消息回 SESSION_ENDED，而不是 NO_SUCH_SESSION）
    await fails(client, 'session.send', { sid: oldest, message: userMessage('x') }, 'SESSION_ENDED');

    // 关闭第 17 个
    expect(await ok(client, 'session.close', { sid: last })).toEqual({});
    await waitSession(client, last, (s) => s.state === 'ended', 10_000);
    lastSeqOf.set(last, lastTurn.lastSeq + 1);

    // THEN 1：最早结束的会话不再出现在 session.list 里
    const after = await listSessions(client);
    expect(after.map((s) => s.sid)).not.toContain(oldest);
    expect(after).toHaveLength(KEPT + 1);

    // THEN 2：对它调用 subscribe、send、interrupt、close 都返回 NO_SUCH_SESSION
    await fails(client, 'session.subscribe', { sid: oldest, afterSeq: 0 }, 'NO_SUCH_SESSION');
    await fails(client, 'session.send', { sid: oldest, message: userMessage('x') }, 'NO_SUCH_SESSION');
    await fails(client, 'session.interrupt', { sid: oldest }, 'NO_SUCH_SESSION');
    await fails(client, 'session.close', { sid: oldest }, 'NO_SUCH_SESSION');

    // THEN 3：其余 16 个已结束的会话（第 2～16 个和刚关闭的第 17 个）仍在列表里，状态和序号不变
    const remaining = [...ended.slice(1), last];
    expect(remaining).toHaveLength(KEPT);
    for (const sid of remaining) {
      expect(after.find((s) => s.sid === sid)).toEqual(listed(sid, 'ended', lastSeqOf.get(sid)!));
    }
    expect(after.filter((s) => s.state === 'ended')).toHaveLength(KEPT);

    // THEN 3：它们都能订阅补发：从头补发出全部事件（含这一轮的 result），最后一条是结束事件。
    // 用一条新的使用端连接订阅，收到的事件只来自补发。
    const replay = await gw.connectClient(CLIENT);
    for (const sid of remaining) {
      await subscribe(replay, sid, 0);
      const endEv = await waitForEvent(replay, sid, isDeepSea);
      expect(endEv).toEqual({ seq: lastSeqOf.get(sid), msg: { type: 'deepsea_session_state', state: 'ended', reason: 'closed' } });
      const evs = events(replay, sid);
      expectConsecutive(evs, 1);
      expect(evs.at(-1)).toEqual(endEv);
      expect(evs).toHaveLength(lastSeqOf.get(sid)!);
      expect(evs.filter(isResult)).toHaveLength(1);
      expect(evs.filter(isDeepSea)).toHaveLength(1);
    }
    // 被释放的会话在补发连接上同样不存在，也没有它的事件
    await fails(replay, 'session.subscribe', { sid: oldest, afterSeq: 0 }, 'NO_SUCH_SESSION');
    expect(events(replay, oldest)).toEqual([]);

    // THEN 4：空闲会话仍为 idle，序号不变
    expect(after.find((s) => s.sid === idle)).toEqual(idleBefore);

    expectNoReplayErrors(agent);
  }, 60_000);
});
