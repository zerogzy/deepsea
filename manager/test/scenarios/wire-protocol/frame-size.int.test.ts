// 场景测试：wire-protocol / 帧大小有上限 / 超过上限的帧 —— 管理端连接层面
// 依据：specs/wire-protocol/spec.md；manager/src/gateway.ts 的说明（ws 的 maxPayload 等于 MAX_FRAME_BYTES，
// 超过的帧关闭发送方连接，关闭码 1009）。
// 协议包里的大小判定已有单元测试（packages/protocol/test/scenarios/wire-protocol/frame-size.test.ts）。
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, execRequestOfSize, isEvent, isRequest, isResponse, sendRpc, subscribe, within } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

describe('wire-protocol / 帧大小有上限 / 超过上限的帧', () => {
  test('使用端发出超过上限的帧：该连接被关闭，同一中转端的另一个使用端照常服务', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    c1.sendRaw(execRequestOfSize('huge-1', 'huge', MAX_FRAME_BYTES + 1));
    const info = await within(c1.closed, 10_000, 'c1 closed');
    expect(info.code).toBe(1009);

    sendRpc(c2, 'other-1', 'exec', { command: 'other-1' });
    const res = await c2.next(isResponse('other-1'));
    expect(res.result).toBeDefined();
    expect(c2.isOpen).toBe(true);
    // 超大帧没有被转发
    expect(seen.map((f) => f.params?.command)).not.toContain('huge');
  }, 30_000);

  test('对照：正好等于上限的帧不关闭连接', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    a.sendRaw(execRequestOfSize('max-1', 'max', MAX_FRAME_BYTES));
    const req = await A.next(isRequest, 15_000);
    expect(req.params.command).toBe('max');
    expect(a.isOpen).toBe(true);
  }, 30_000);

  test('中转端发出超过上限的帧：该连接被关闭，另一台中转端和它的使用端照常服务', async () => {
    gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
    const A = await gw.connectAgent('agent-a');
    const B = await gw.connectAgent('agent-b');
    const a = await gw.connectClient('client-agent-a');
    const b = await gw.connectClient('client-agent-b');
    const aCid = await subscribe(a, A, 's1');
    const bCid = await subscribe(b, B, 's1');

    const head = `{"ch":"session","sid":"s1","seq":1,"cid":"${aCid}","msg":{"pad":"`;
    const tail = '"}}';
    const pad = MAX_FRAME_BYTES + 1 - Buffer.byteLength(head) - Buffer.byteLength(tail);
    const huge = head + 'p'.repeat(pad) + tail;
    expect(Buffer.byteLength(huge)).toBe(MAX_FRAME_BYTES + 1);
    A.sendRaw(huge);

    const info = await within(A.closed, 10_000, 'agent A closed');
    expect(info.code).toBe(1009);
    // a 没有收到超大事件
    await a.expectNoFrame(isEvent(), 200);

    // B 和 b 照常
    B.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant', marker: 'B-ok' }, cid: bCid });
    expect((await b.next(isEvent('s1'))).msg.marker).toBe('B-ok');
    sendRpc(b, 'rb', 'session.list', {});
    const req = await B.next(isRequest);
    B.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await b.next(isResponse('rb'))).result).toEqual({ sessions: [] });
  }, 30_000);
});
