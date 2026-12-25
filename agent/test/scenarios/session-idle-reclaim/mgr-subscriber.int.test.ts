// 场景测试：session-idle-reclaim / 只在等回答时的等待上限 / 只有审计订阅时照样计时
// 依据：openspec/changes/p2-manager/specs/session-idle-reclaim/spec.md「只在等回答时的等待上限」（管理端的审计订阅，
// cid 为 mgr，不算订阅者）；design.md 决策 9（保留的 cid 是 mgr，session.subscribe 照常接受 cid 为 mgr 的请求）、
// 决策 15（subscriberCount 不算 cid 为 mgr 的订阅者和游标）。
//
// 做法（见 helpers.ts）：中转端连测试自己的假管理端，测试直接以 cid 收发原始帧。使用端是 cid c1，
// 审计订阅是 cid mgr 的 session.subscribe，"最后一个使用端订阅者断开"是发 client_gone c1。
// 待回答状态用 perm-deny / perm-allow 停在 Bash 的审批请求上（开会话时 permissionMode 给 default，与录制一致）；
// 中转端作废请求时给 SDK 一个 deny，所以会被作废的用例用 perm-deny。空闲规则不是被测对象，idleMs 设为 0。
//
// mgr 的订阅一直在，所以它会收到作废和休眠事件：直接在 mgr 的事件流上等，不用轮询。
// 对照用例把 mgr 换成一个普通使用端 cid（c2）的订阅，其余相同：会话不休眠，请求仍可回答。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups, exited, expectNoReplayErrors, isControlRequest, isDormant, isResult, isSettled, sleep, waitUntil } from '../session-helpers.ts';
import { clientGone, linkEvents, openAs, rpc, sendAs, sessionOf, setupDirect, subscribeAs, waitLinkEvent } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 等待上限（毫秒）。 */
const U = 300;
/** 等休眠事件的期限：远大于 U，比单个测试的超时短。 */
const DORMANT_DEADLINE_MS = 5000;

describe('session-idle-reclaim / 只在等回答时的等待上限 / 只有审计订阅时照样计时', () => {
  test('有一个待回答的请求，最后一个使用端订阅者断开，cid 为 mgr 的订阅一直在：断开满 U 之后按无人值守休眠，这个请求被作废（mgr 的事件流上依次是 settled / cancelled 和 dormant / unattended）', async () => {
    const seq = createReplaySpawnSequence([loadRecording('perm-deny')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    const sid = await openAs(link, 'c1', { permissionMode: 'default' });
    await subscribeAs(link, 'c1', sid, 0);
    await subscribeAs(link, RESERVED_CID, sid, 0);
    await sendAs(link, 'c1', sid, 'run the command');
    const req = await waitLinkEvent(link, 'c1', sid, isControlRequest, 3000);
    const requestId = req.msg.request_id as string;
    // 前提：mgr 的订阅确实生效了，它也收到了这个请求
    const reqToMgr = await waitLinkEvent(link, RESERVED_CID, sid, isControlRequest, 3000);
    expect(reqToMgr.msg.request_id).toBe(requestId);

    const leftAt = Date.now(); // 中转端得知断开一定晚于这个时刻
    clientGone(link, 'c1');

    const dormant = await waitLinkEvent(link, RESERVED_CID, sid, isDormant(), DORMANT_DEADLINE_MS);
    expect(dormant.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'unattended' });
    expect(dormant.at).toBeGreaterThanOrEqual(leftAt + U);

    const evs = linkEvents(link, RESERVED_CID, sid);
    const settled = evs.filter(isSettled(requestId));
    expect(settled).toHaveLength(1);
    expect(settled[0]!.msg).toEqual({ type: 'deepsea_request_settled', request_id: requestId, outcome: 'cancelled' });
    expect(settled[0]!.seq).toBeGreaterThan(reqToMgr.seq);
    expect(settled[0]!.seq).toBeLessThan(dormant.seq);
    expect(evs.filter(isDormant())).toHaveLength(1);

    // 请求已作废；claude 进程退出；中转端没有替用户回答（claude 收到的回答只有作废时的 deny）
    const late = await rpc(link, 'c3', 'session.answer', { sid, requestId, response: { behavior: 'allow' } });
    expect(late.result).toBeUndefined();
    expect(late.error?.code).toBe('NO_SUCH_REQUEST');
    await waitUntil(() => exited(seq.spawns[0]!.proc), 2000, 'claude exit');
    for (const m of seq.spawns[0]!.proc.inputMessages) {
      if (m?.type === 'control_response') expect(m.response?.response?.behavior).toBe('deny');
    }
    expect((await sessionOf(link, 'c3', sid)).state).toBe('dormant');
    expect(seq.spawns).toHaveLength(1);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });

  test('对照：同样条件下一直在的是普通使用端 cid（c2）的订阅：超过 U 很久仍不休眠，请求仍可回答，这一轮照常结束', async () => {
    const seq = createReplaySpawnSequence([loadRecording('perm-allow')]);
    const { agent, link } = await setupDirect(cleanups, { claude: seq, reclaim: { idleMs: 0, unattendedMs: U } });
    const sid = await openAs(link, 'c1', { permissionMode: 'default' });
    await subscribeAs(link, 'c1', sid, 0);
    await subscribeAs(link, 'c2', sid, 0);
    await sendAs(link, 'c1', sid, 'run the command');
    const req = await waitLinkEvent(link, 'c2', sid, isControlRequest, 3000);

    clientGone(link, 'c1');
    await sleep(3 * U);
    expect(linkEvents(link, 'c2', sid).some(isDormant())).toBe(false);
    expect(exited(seq.spawns[0]!.proc)).toBe(false);
    expect(await sessionOf(link, 'c2', sid)).toMatchObject({ state: 'running', pending: 1 });

    const res = await rpc(link, 'c2', 'session.answer', { sid, requestId: req.msg.request_id, response: { behavior: 'allow' } });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    const result = await waitLinkEvent(link, 'c2', sid, isResult, 5000);
    expect(result.msg.subtype).toBe('success');
    expect(linkEvents(link, 'c2', sid).some(isDormant())).toBe(false);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
