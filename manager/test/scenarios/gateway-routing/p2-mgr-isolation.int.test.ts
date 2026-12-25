// 场景测试（数据库模式）：gateway-routing / 管理端自己的请求和订阅不投递给使用端
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「管理端自己的请求和订阅不投递给使用端」的
// "审计订阅的事件"；design.md 决策 9（保留的 cid 是 mgr；中转端发来的 cid 为 mgr 的事件、subscription_lost 和流帧
// 只交给审计，不投递给任何使用端；流帧直接丢弃）。tasks.md 9.1 清单第 3 条：cid 为 mgr 的会话事件、subscription_lost、
// 流帧，以及 requestAgent 的响应，都不到任何使用端连接。
//
// 做法：中转端用原始连接（tm.connectAgent）模拟，测试自己读请求、手写回应，精确控制它发出的帧。
// "不投递"类断言都配一个对照：同一条中转端连接上、在被丢弃的帧之后发出的、发给 a 的帧确实到了
// （同一条连接上管理端按顺序处理、按顺序转发，对照帧到了就说明前面那帧如果被转发也早该到了）。
import { RESERVED_CID } from '@deepsea/protocol';
import type { StreamFrame } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isEvent, isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subscribe, subWithVmAs } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
/** requestAgent 的期限（真实时钟；中转端是本机回环上的测试连接，回得很快）。 */
const MGR_TIMEOUT_MS = 5000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (u: Uint8Array): string => Buffer.from(u).toString('utf8');
const event = (sid: string, seq: number, marker: string, cid: string) => ({ ch: 'session', sid, seq, msg: { type: 'assistant', marker }, cid });
const isLost = (sid?: string) => (f: ReceivedFrame) =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'subscription_lost' && (sid === undefined || f.sid === sid);

/**
 * alice 分到 vm-a，中转端（原始连接）在线，alice 连着。
 * 中转端连接传 answerAudit: false：这里的用例自己以 mgr 发 session.subscribe 并在 A 上读、自己回（mgrSubscribe），
 * 测试工具默认的代回会把它吞掉。代价是管理端连上时以 cid mgr 发的审计 session.list 也要自己回：在这里读到它、
 * 回空列表，免得管理端挂着一个没人回的请求。它只进 A.frames，不影响下面对 a 的帧断言。
 */
async function aliceOnVmA(m: TestManager): Promise<{ vmId: string; A: TestConnection; a: TestConnection }> {
  // 只登录一次后台（subWithVm 里每一步都重新登录）
  const x = await subWithVmAs(m, await m.adminSession(), 'alice', PASSWORD, 'vm-a');
  const A = await mustConnectAgent(m, x.agentToken, { answerAudit: false });
  const list = await A.next((f) => isRequest(f) && f.method === 'session.list');
  expect(list.cid).toBe(RESERVED_CID);
  A.send({ ch: 'rpc', id: list.id, result: { sessions: [] } });
  const a = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));
  return { vmId: x.vmId, A, a };
}

/** 管理端以 mgr 订阅 sid：中转端（原始连接）看到 cid 为 mgr 的 session.subscribe，回成功，requestAgent 以 ok 结束。 */
async function mgrSubscribe(m: TestManager, vmId: string, A: TestConnection, sid: string): Promise<void> {
  const p = m.requestAgent(vmId, 'session.subscribe', { sid, afterSeq: 0 }, { timeoutMs: MGR_TIMEOUT_MS });
  const req = await A.next((f) => isRequest(f) && f.method === 'session.subscribe' && f.params?.sid === sid);
  expect(req.cid).toBe(RESERVED_CID);
  A.send({ ch: 'rpc', id: req.id, result: {} });
  const r = await p;
  expect(r).toEqual({ ok: true, result: {} });
}

describe('gateway-routing / 管理端自己的请求和订阅不投递给使用端 / 审计订阅的事件', () => {
  test('管理端以 mgr 订阅了 s1，a 也订阅了 s1，中转端发出 cid 为 mgr 的事件：a 只收到发给 a 自己的那一份', async () => {
    tm = await startTestManager();
    const { vmId, A, a } = await aliceOnVmA(tm);
    await mgrSubscribe(tm, vmId, A, 's1');
    const aCid = await subscribe(a, A, 's1');
    expect(aCid).not.toBe(RESERVED_CID);

    // 先发给 mgr 的那一份，再发给 a 的那一份（对照）
    A.send(event('s1', 1, 'for-mgr', RESERVED_CID));
    A.send(event('s1', 1, 'for-a', aCid));
    const got = await a.next(isEvent('s1'));
    expect(got.msg.marker).toBe('for-a');
    expect(got.cid).toBeUndefined();
    await a.expectNoFrame(isEvent(), 300);
    expect(a.frames.filter(isEvent())).toHaveLength(1);
  });

  test('管理端的 requestAgent 的响应不送到使用端：a 只收到自己那次订阅的响应', async () => {
    tm = await startTestManager();
    const { vmId, A, a } = await aliceOnVmA(tm);
    await mgrSubscribe(tm, vmId, A, 's1');
    await subscribe(a, A, 's1', 'a-sub');
    await a.expectNoFrame(isResponse(), 300);
    const responses = a.frames.filter(isResponse());
    expect(responses.map((f) => f.id)).toEqual(['a-sub']);
  });

  test('只有管理端订阅了的会话（a 没订阅）：cid 为 mgr 的事件也不到 a', async () => {
    tm = await startTestManager();
    const { vmId, A, a } = await aliceOnVmA(tm);
    await mgrSubscribe(tm, vmId, A, 's-audit');
    const aCid = await subscribe(a, A, 's-own');

    A.send(event('s-audit', 1, 'audit-only', RESERVED_CID));
    A.send(event('s-own', 1, 'own', aCid));
    expect((await a.next(isEvent())).msg.marker).toBe('own');
    await a.expectNoFrame(isEvent(), 300);
    expect(a.frames.filter(isEvent('s-audit'))).toHaveLength(0);
  });

  test('cid 为 mgr 的 subscription_lost 不到 a；之后发给 a 的 subscription_lost 照常到', async () => {
    tm = await startTestManager();
    const { vmId, A, a } = await aliceOnVmA(tm);
    await mgrSubscribe(tm, vmId, A, 's1');
    const aCid = await subscribe(a, A, 's1');

    A.send({ ch: 'ctl', type: 'subscription_lost', cid: RESERVED_CID, sid: 's1', oldestSeq: 50 });
    // 对照：mgr 的 subscription_lost 如果误投给了 a，a 的 s1 订阅会被去掉，这条事件就到不了
    A.send(event('s1', 60, 'still-subscribed', aCid));
    expect((await a.next(isEvent('s1'))).msg.marker).toBe('still-subscribed');
    A.send({ ch: 'ctl', type: 'subscription_lost', cid: aCid, sid: 's1', oldestSeq: 70 });
    const lost = await a.next(isLost('s1'));
    expect(lost).toEqual({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 70 });
    await a.expectNoFrame(isLost(), 300);
    expect(a.frames.filter(isLost())).toHaveLength(1);
  });

  test('cid 为 mgr 的流帧不到 a（即使 a 正开着同一个 streamId 的流）；之后发给 a 的流帧照常到', async () => {
    tm = await startTestManager();
    const { A, a } = await aliceOnVmA(tm);
    // a 打开 streamId 1 的 exec.stream
    sendRpc(a, 'open-1', 'exec.stream', { streamId: 1, command: 'cat' });
    const req = await A.next((f) => isRequest(f) && f.method === 'exec.stream');
    const aCid = req.cid as string;
    A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await a.next(isResponse('open-1'))).error).toBeUndefined();

    const data = (s: string): StreamFrame => ({ op: 'data', streamId: 1, data: enc(s) });
    A.sendStream({ ...data('for-mgr'), cid: RESERVED_CID });
    A.sendStream({ ...data('for-a'), cid: aCid });
    const f = await a.nextStream((x) => x.streamId === 1);
    expect(f.op).toBe('data');
    expect(text((f as { data: Uint8Array }).data)).toBe('for-a');
    await a.expectNoStream(() => true, 300);
  });
});
