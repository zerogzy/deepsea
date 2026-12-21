// 场景测试：gateway-routing / 客户端只能访问绑定的中转端、不信任中转端给出的路由
// 依据：specs/gateway-routing/spec.md；design.md 决策 6（管理端改写请求 ID、带 cid；事件按 cid 和订阅关系投递）。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { execResult, isEvent, isRequest, isResponse, isRpc, sendRpc, subscribe } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

/** 两台中转端 A、B，各绑一个使用端 a、b，全部连上。 */
async function twoPairs() {
  gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
  const A = await gw.connectAgent('agent-a');
  const B = await gw.connectAgent('agent-b');
  const a = await gw.connectClient('client-agent-a');
  const b = await gw.connectClient('client-agent-b');
  return { A, B, a, b };
}

describe('gateway-routing / 客户端只能访问绑定的中转端 / 两台中转端各绑一个客户端', () => {
  test('a 的请求只到 A，b 的只到 B；响应和事件各回各的', async () => {
    const { A, B, a, b } = await twoPairs();

    // 两边订阅同名会话，确认事件不会因为 sid 相同串到另一边
    const aCid = await subscribe(a, A, 's1', 'sub-a');
    const bCid = await subscribe(b, B, 's1', 'sub-b');

    // 两边同时发请求（相同的请求 id）
    sendRpc(a, 'r1', 'exec', { command: 'from-a' });
    sendRpc(b, 'r1', 'exec', { command: 'from-b' });
    const reqA = await A.next(isRequest);
    const reqB = await B.next(isRequest);
    expect(reqA.params.command).toBe('from-a');
    expect(reqA.cid).toBe(aCid);
    expect(reqB.params.command).toBe('from-b');
    expect(reqB.cid).toBe(bCid);

    // 两边同时发事件、回响应
    A.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'A-event' }, cid: aCid });
    B.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'B-event' }, cid: bCid });
    A.send({ ch: 'rpc', id: reqA.id, result: execResult('A-out') });
    B.send({ ch: 'rpc', id: reqB.id, result: execResult('B-out') });

    const resA = await a.next(isResponse('r1'));
    const resB = await b.next(isResponse('r1'));
    expect(resA.result.stdout).toBe('A-out');
    expect(resB.result.stdout).toBe('B-out');
    const evA = await a.next(isEvent('s1'));
    const evB = await b.next(isEvent('s1'));
    expect(evA).toEqual({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'A-event' } });
    expect(evB).toEqual({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'B-event' } });

    // 之后谁也没有收到对方的东西
    await Promise.all([
      a.expectNoFrame((f) => isRpc(f) || isEvent()(f), 300),
      b.expectNoFrame((f) => isRpc(f) || isEvent()(f), 300),
      A.expectNoFrame(isRequest, 300),
      B.expectNoFrame(isRequest, 300),
    ]);
    const aText = JSON.stringify(a.frames);
    const bText = JSON.stringify(b.frames);
    expect(aText).not.toContain('B-event');
    expect(aText).not.toContain('B-out');
    expect(bText).not.toContain('A-event');
    expect(bText).not.toContain('A-out');
  });
});

describe('gateway-routing / 客户端只能访问绑定的中转端 / 客户端在帧里伪造路由字段', () => {
  test('帧里指向 B 或 b 的连接的字段被忽略，请求只到 A', async () => {
    const { A, B, a, b } = await twoPairs();

    // 先拿到 b 的连接 ID 和 a 自己的连接 ID
    const bCid = await subscribe(b, B, 's-b', 'sub-b');
    const aCid = await subscribe(a, A, 's-a', 'sub-a');
    expect(bCid).not.toBe(aCid);

    // a 在帧的顶层和 params 里塞各种指向 B / b 的字段
    a.send({
      ch: 'rpc',
      id: 'forged-1',
      method: 'exec',
      params: { command: 'forged', cid: bCid, agentId: 'agent-b', agent: 'agent-b', target: 'agent-b' },
      cid: bCid,
      agentId: 'agent-b',
      agent: 'agent-b',
      target: 'agent-b',
      to: 'agent-b',
      client: 'client-agent-b',
    });

    const req = await A.next(isRequest);
    expect(req.params.command).toBe('forged');
    expect(req.cid).toBe(aCid);
    // 转出去的帧里不再带 b 的连接 ID
    expect(JSON.stringify(req)).not.toContain(bCid);
    await B.expectNoFrame(() => true, 300);

    A.send({ ch: 'rpc', id: req.id, result: execResult('ok') });
    const res = await a.next(isResponse('forged-1'));
    expect(res.result.stdout).toBe('ok');
    await b.expectNoFrame(isRpc, 200);
  });
});

describe('gateway-routing / 不信任中转端给出的路由 / 中转端试图把事件发给别的客户端', () => {
  test('B 发出带 a 的 cid 的会话事件：被丢弃，a 收不到', async () => {
    const { A, B, a } = await twoPairs();
    const aCid = await subscribe(a, A, 's1');

    B.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'from-B' }, cid: aCid });
    await a.expectNoFrame(isEvent(), 400);

    // 对照：A 发的同一个事件能到
    A.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'from-A' }, cid: aCid });
    const ev = await a.next(isEvent('s1'));
    expect(ev.msg.marker).toBe('from-A');
    expect(JSON.stringify(a.frames)).not.toContain('from-B');
  });

  test('B 用发给 A 的请求 ID 回响应：被丢弃，a 只收到 A 的那一个', async () => {
    const { A, B, a } = await twoPairs();
    sendRpc(a, 'r1', 'exec', { command: 'x' });
    const req = await A.next(isRequest);

    B.send({ ch: 'rpc', id: req.id, result: execResult('from-B') });
    await a.expectNoFrame(isRpc, 400);

    A.send({ ch: 'rpc', id: req.id, result: execResult('from-A') });
    const res = await a.next(isResponse('r1'));
    expect(res.result.stdout).toBe('from-A');
    await a.expectNoFrame(isRpc, 200);
  });

  test('事件只投给成功订阅过该会话的连接：没订阅的会话、订阅失败的会话都丢弃', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const aCid = await subscribe(a, A, 's-ok');

    // 订阅被中转端拒绝的会话
    sendRpc(a, 'sub-bad', 'session.subscribe', { sid: 's-bad', afterSeq: 0 });
    const req = await A.next((f) => isRequest(f) && f.params?.sid === 's-bad');
    A.send({ ch: 'rpc', id: req.id, error: { code: 'NO_SUCH_SESSION', message: 'no such session' } });
    const res = await a.next(isResponse('sub-bad'));
    expect(res.error.code).toBe('NO_SUCH_SESSION');

    A.send({ ch: 'session', sid: 's-never', seq: 1, msg: { type: 'x' }, cid: aCid });
    A.send({ ch: 'session', sid: 's-bad', seq: 1, msg: { type: 'x' }, cid: aCid });
    A.send({ ch: 'session', sid: 's-ok', seq: 1, msg: { type: 'x' }, cid: aCid });
    const ev = await a.next(isEvent());
    expect(ev.sid).toBe('s-ok');
    await a.expectNoFrame(isEvent(), 300);
  });
});

describe('gateway-routing / 不信任中转端给出的路由 / 中转端回复不存在的请求', () => {
  test('id 不对应任何未完成请求的响应被丢弃', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');

    // 从没发过的 id，以及使用端自己的原请求 id（不是管理端发给中转端的 id）
    A.send({ ch: 'rpc', id: 'never-sent', result: execResult('bogus') });
    sendRpc(a, 'r1', 'exec', { command: 'x' });
    const req = await A.next(isRequest);
    if (req.id !== 'r1') A.send({ ch: 'rpc', id: 'r1', result: execResult('bogus') });
    await a.expectNoFrame(isRpc, 300);

    // 正常回复能到
    A.send({ ch: 'rpc', id: req.id, result: execResult('real') });
    const res = await a.next(isResponse('r1'));
    expect(res.result.stdout).toBe('real');

    // 已经完成的请求再回一次：丢弃
    A.send({ ch: 'rpc', id: req.id, result: execResult('again') });
    await a.expectNoFrame(isRpc, 300);
    expect(JSON.stringify(a.frames)).not.toContain('bogus');
    expect(A.isOpen).toBe(true);
  });
});
