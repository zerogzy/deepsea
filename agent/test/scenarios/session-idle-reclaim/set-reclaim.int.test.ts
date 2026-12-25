// 场景测试：session-idle-reclaim / 回收时长可以配置 / 下发更短的空闲时长、下发的值不合法
// 依据：openspec/changes/p2-manager/specs/session-idle-reclaim/spec.md「回收时长可以配置」（管理端用 agent.setReclaim
// 下发两项时长，中转端收到后立即对所有会话按新值重算到期时刻；配置里的值只作还没收到下发时的默认值）；design.md 决策 9
// （agent.setReclaim 参数 {idleMs, unattendedMs}、结果 {}；agent.* 的请求 cid 不是 mgr 时回 UNKNOWN_METHOD）、
// 决策 15（校验两个值是 0 到 2147483647 的整数，通过后立即替换、重算；不合法回 BAD_REQUEST，原来的时长不变）；
// protocol manager-methods.ts（agent.setReclaim 的参数是 strictObject，MAX_RECLAIM_MS）。
//
// 做法（见 helpers.ts）：中转端连测试自己的假管理端，测试以 cid mgr 直接发 agent.setReclaim；使用端是 cid c1。
// 中转端用真实时钟，规格里的时长按 1/60 缩短：配置 30 分钟 → 30 秒，已经空闲 2 分钟 → 2 秒，下发 1 分钟 → 1 秒。
//
// "立即休眠"的判别：下发的新时长 NEW 比已经空闲的时长短。按新值重算时到期时刻已经过了，应当马上休眠；
// 要是错误地从收到下发时重新计时，会在下发之后满 NEW 才休眠。所以断言休眠事件在下发之后不到 NEW 就到了。
//
// "仍按原来的时长回收"：原时长 T 取 1 秒，下发不合法的值（其中好几个的 idleMs 是 1，被采纳就会马上休眠）之后，
// 会话照样休眠，且离这一轮最后一条事件不早于 T。和 idle.int.test.ts 一样，按同一条连接上两条事件的到达间隔近似中转端的
// 间隔，留 ARRIVAL_SLACK_MS 的余量。T 比第一条消息之前的空档（几个本机 RPC）大得多，并显式断言第一轮结束前没休眠过。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import type { ReplaySpawnSequence } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups, exited, expectNoReplayErrors, isControlRequest, isDormant, isResult, isSettled, sleep, waitUntil } from '../session-helpers.ts';
import type { AgentLink, LinkEv } from './helpers.ts';
import {
  clientGone,
  linkEvents,
  openAs,
  rpc,
  rpcFails,
  sendAs,
  sessionOf,
  setupDirect,
  subscribeAs,
  waitDormantVia,
  waitLinkEvent,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 规格的默认等待上限（24 小时）：只改空闲时长的下发里，等待上限给这个值。 */
const DAY_MS = 86_400_000;
const ARRIVAL_SLACK_MS = 10;
/** 原来的（短）空闲时长。 */
const T = 1000;

/** 开一个会话（c1 订阅着），跑完第一轮；断言第一轮结束前没休眠过、只启动过一次 claude。返回 sid 和这一轮的 result 事件。 */
async function firstTurn(link: AgentLink, seq: ReplaySpawnSequence): Promise<{ sid: string; result: LinkEv }> {
  const sid = await openAs(link, 'c1');
  await subscribeAs(link, 'c1', sid, 0);
  await sendAs(link, 'c1', sid, 'remember 42');
  const result = await waitLinkEvent(link, 'c1', sid, isResult, 5000);
  expect(linkEvents(link, 'c1', sid).filter((e) => e.seq < result.seq).some(isDormant()), 'went dormant before the first turn ended').toBe(false);
  expect(seq.spawns).toHaveLength(1);
  return { sid, result };
}

/**
 * 等 c1 上的休眠事件，断言原因是 idle，且离这一轮最后一条事件（休眠事件之前的那一条）不早于 T。返回休眠事件。
 */
async function expectIdleAfterOriginalT(link: AgentLink, sid: string): Promise<LinkEv> {
  const dormant = await waitLinkEvent(link, 'c1', sid, isDormant(), 5000);
  expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
  const lastOfTurn = linkEvents(link, 'c1', sid)
    .filter((e) => e.seq < dormant.seq)
    .at(-1)!;
  expect(dormant.at - lastOfTurn.at).toBeGreaterThanOrEqual(T - ARRIVAL_SLACK_MS);
  return dormant;
}

describe('session-idle-reclaim / 回收时长可以配置 / 下发更短的空闲时长', () => {
  test('配置的空闲时长 30 秒（按比例代 30 分钟），会话已经空闲 2 秒，以 cid mgr 下发空闲时长 1 秒：agent.setReclaim 回 {}；会话立即休眠（下发之后不到 1 秒），reason 为 idle', async () => {
    const CONFIG = 30_000;
    const ELAPSED = 2000;
    const NEW = 1000;
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: CONFIG } });
    const { sid, result } = await firstTurn(link, seq);

    await sleep(result.at + ELAPSED - Date.now());
    // 前提：下发之前没有休眠
    expect(linkEvents(link, 'c1', sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);

    const sentAt = Date.now();
    const res = await rpc(link, RESERVED_CID, 'agent.setReclaim', { idleMs: NEW, unattendedMs: DAY_MS });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    const dormant = await waitLinkEvent(link, 'c1', sid, isDormant(), 5000);
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    expect(dormant.at - sentAt).toBeLessThan(NEW);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect((await sessionOf(link, 'c1', sid)).state).toBe('dormant');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

  test('补充：下发更短、已经过了的等待上限（配置 30 秒，没有订阅者已 1 秒，下发 0.5 秒）：回 {}；有待回答请求的会话立即按无人值守休眠，请求被作废', async () => {
    const CONFIG = 30_000;
    const ELAPSED = 1000;
    const NEW = 500;
    const seq = createReplaySpawnSequence([loadRecording('perm-deny')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: CONFIG } });
    const sid = await openAs(link, 'c1', { permissionMode: 'default' });
    await subscribeAs(link, 'c1', sid, 0);
    await sendAs(link, 'c1', sid, 'run the command');
    const req = await waitLinkEvent(link, 'c1', sid, isControlRequest, 3000);
    const requestId = req.msg.request_id as string;
    const leftAt = Date.now();
    clientGone(link, 'c1');

    await sleep(leftAt + ELAPSED - Date.now());
    // 前提：下发之前还在等回答（c9 只调 session.list，不订阅）
    expect(await sessionOf(link, 'c9', sid)).toMatchObject({ state: 'running', pending: 1 });

    const sentAt = Date.now();
    const res = await rpc(link, RESERVED_CID, 'agent.setReclaim', { idleMs: 0, unattendedMs: NEW });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    const seenAt = await waitDormantVia(link, 'c9', sid, 5000);
    expect(seenAt - sentAt).toBeLessThan(NEW);

    // 事后订阅：settled / cancelled 在 dormant / unattended 之前
    await subscribeAs(link, 'c9', sid, 0);
    const dormant = await waitLinkEvent(link, 'c9', sid, isDormant(), 3000);
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' });
    const settled = linkEvents(link, 'c9', sid).filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeLessThan(dormant.seq);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

  test('补充：下发空闲时长 0（永不按空闲回收）：回 {}；原来 1 秒的空闲时长不再生效，空闲 3 秒仍不休眠', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const { sid, result } = await firstTurn(link, seq);
    const res = await rpc(link, RESERVED_CID, 'agent.setReclaim', { idleMs: 0, unattendedMs: DAY_MS });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    // 前提：下发在原时长到期之前就生效了
    expect(Date.now()).toBeLessThan(result.at + T);

    await sleep(result.at + 3 * T - Date.now());
    expect(linkEvents(link, 'c1', sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect((await sessionOf(link, 'c1', sid)).state).not.toBe('dormant');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-idle-reclaim / 回收时长可以配置 / 下发的值不合法', () => {
  test('下发的空闲时长为 -1：agent.setReclaim 回 BAD_REQUEST；之后仍按原来的 1 秒回收（休眠，reason 为 idle，离最后一次活动不早于 1 秒）', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const { sid, result } = await firstTurn(link, seq);

    await rpcFails(link, RESERVED_CID, 'agent.setReclaim', { idleMs: -1, unattendedMs: DAY_MS }, 'BAD_REQUEST');
    // 前提：不合法的下发在原时长到期之前就处理完了
    expect(Date.now()).toBeLessThan(result.at + T);

    await expectIdleAfterOriginalT(link, sid);
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

  test('补充：小数、超过 2147483647、负的等待上限、多余字段、缺字段、字符串、params 不是对象都回 BAD_REQUEST，一项都不生效（其中 idleMs 为 1 的被采纳就会马上休眠）；之后仍按原来的 1 秒回收', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const { sid, result } = await firstTurn(link, seq);

    const bad: unknown[] = [
      { idleMs: 1.5, unattendedMs: DAY_MS },
      { idleMs: 2147483648, unattendedMs: DAY_MS },
      { idleMs: 1, unattendedMs: 2147483648 },
      { idleMs: 1, unattendedMs: -1 },
      { idleMs: 1, unattendedMs: 0.5 },
      { idleMs: 1, unattendedMs: DAY_MS, extra: 1 },
      { idleMs: 1 },
      { unattendedMs: DAY_MS },
      { idleMs: '1', unattendedMs: DAY_MS },
      { idleMs: null, unattendedMs: DAY_MS },
      [1, DAY_MS],
    ];
    for (const params of bad) {
      const res = await rpc(link, RESERVED_CID, 'agent.setReclaim', params);
      expect(res.result, `accepted ${JSON.stringify(params)}`).toBeUndefined();
      expect(res.error?.code, `params ${JSON.stringify(params)}`).toBe('BAD_REQUEST');
    }
    // 前提：这些下发都在原时长到期之前处理完了
    expect(Date.now()).toBeLessThan(result.at + T);

    await expectIdleAfterOriginalT(link, sid);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

  test('补充：cid 不是 mgr（c1）的 agent.setReclaim {idleMs: 1}：回 UNKNOWN_METHOD，不生效，之后仍按原来的 1 秒回收', async () => {
    const seq = createReplaySpawnSequence([loadRecording('resume-1')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: T } });
    const { sid, result } = await firstTurn(link, seq);

    await rpcFails(link, 'c1', 'agent.setReclaim', { idleMs: 1, unattendedMs: DAY_MS }, 'UNKNOWN_METHOD');
    expect(Date.now()).toBeLessThan(result.at + T);

    await expectIdleAfterOriginalT(link, sid);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
