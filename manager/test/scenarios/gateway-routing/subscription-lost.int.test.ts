// 场景测试：gateway-routing / 事件丢失的通知只发给订阅了这个会话的连接
// 依据：gateway-routing 规格同名需求；wire-protocol 规格里 subscription_lost 的格式
// （中转端到管理端带 cid，管理端到使用端不带）。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isEvent, isRequest, isResponse, sendRpc, subscribe } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const isLost =
  (sid?: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'subscription_lost' && (sid === undefined || f.sid === sid);

const event = (sid: string, seq: number, marker: string, cid: string) => ({ ch: 'session', sid, seq, msg: { type: 'assistant', marker }, cid });

describe('gateway-routing / 事件丢失的通知只发给订阅了这个会话的连接 / 转给订阅者', () => {
  test('订阅了 s1 的使用端收到去掉 cid 的通知；重新订阅之前中转端再发来的 s1 事件不投递给它', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');
    await subscribe(a, A, 's2');

    // 前提：订阅之后 s1 的事件能到
    A.send(event('s1', 119, 'before-lost', cid));
    expect((await a.next(isEvent('s1'))).msg.marker).toBe('before-lost');

    A.send({ ch: 'ctl', type: 'subscription_lost', cid, sid: 's1', oldestSeq: 120 });
    const lost = await a.next(isLost('s1'));
    expect(lost).toEqual({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 120 });

    // 之后 s1 的事件不投递；对照：排在后面的 s2 事件照常投递
    A.send(event('s1', 120, 'after-lost-1', cid));
    A.send(event('s1', 121, 'after-lost-2', cid));
    A.send(event('s2', 1, 's2-sentinel', cid));
    expect((await a.next(isEvent('s2'))).msg.marker).toBe('s2-sentinel');
    await a.expectNoFrame(isEvent('s1'), 200);

    // 重新订阅之后，s1 的事件又能到
    await subscribe(a, A, 's1', 'resub-s1');
    A.send(event('s1', 122, 'after-resub', cid));
    expect((await a.next(isEvent('s1'))).msg.marker).toBe('after-resub');
    expect(JSON.stringify(a.frames)).not.toContain('after-lost');
  });

  test('正在订阅（还没收到订阅结果）的会话也算订阅了：通知转给这条连接', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    sendRpc(a, 'sub-s3', 'session.subscribe', { sid: 's3', afterSeq: 0 });
    const req = await A.next((f) => isRequest(f) && f.method === 'session.subscribe');

    A.send({ ch: 'ctl', type: 'subscription_lost', cid: req.cid, sid: 's3', oldestSeq: 7 });
    expect(await a.next(isLost('s3'))).toEqual({ ch: 'ctl', type: 'subscription_lost', sid: 's3', oldestSeq: 7 });

    A.send({ ch: 'rpc', id: req.id, error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 7 } } });
    expect((await a.next(isResponse('sub-s3'))).error).toBeDefined();
  });

  test('cid 连在这台中转端上，但这条连接没订阅过这个会话：丢弃', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');

    A.send({ ch: 'ctl', type: 'subscription_lost', cid, sid: 's-other', oldestSeq: 5 });
    // 对照：排在后面的、订阅过的会话的通知能到
    A.send({ ch: 'ctl', type: 'subscription_lost', cid, sid: 's1', oldestSeq: 9 });
    expect((await a.next(isLost())).sid).toBe('s1');
    await a.expectNoFrame(isLost(), 200);
  });
});

describe('gateway-routing / 事件丢失的通知只发给订阅了这个会话的连接 / 发给别的连接', () => {
  test('中转端 B 发来 cid 是绑定 A 的使用端连接的 subscription_lost：丢弃，那个使用端收不到，订阅也不受影响', async () => {
    gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
    const A = await gw.connectAgent('agent-a');
    const B = await gw.connectAgent('agent-b');
    const a = await gw.connectClient('client-agent-a');
    const b = await gw.connectClient('client-agent-b');
    const aCid = await subscribe(a, A, 's1');
    await subscribe(b, B, 's1');

    B.send({ ch: 'ctl', type: 'subscription_lost', cid: aCid, sid: 's1', oldestSeq: 120 });
    await Promise.all([a.expectNoFrame(isLost(), 400), b.expectNoFrame(isLost(), 400)]);

    // a 对 s1 的订阅没有被去掉：A 发的 s1 事件照常到
    A.send(event('s1', 1, 'still-subscribed', aCid));
    expect((await a.next(isEvent('s1'))).msg.marker).toBe('still-subscribed');
    // 对照：A 发的同一个通知能到
    A.send({ ch: 'ctl', type: 'subscription_lost', cid: aCid, sid: 's1', oldestSeq: 120 });
    expect(await a.next(isLost('s1'))).toEqual({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 120 });
  });
});
