// 场景测试：gateway-routing / 中转端离线时明确告知客户端
// 依据：specs/gateway-routing/spec.md；状态通知格式 {ch:'ctl',type:'agent_status',online}。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, isResponse, isStatus, sendRpc, waitFrameAfter } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

describe('gateway-routing / 中转端离线时明确告知客户端 / 中转端不在线时发请求', () => {
  test('中转端从没连过：请求立即收到 AGENT_OFFLINE', async () => {
    gw = await startTestGateway();
    const a = await gw.connectClient('client-agent-a');
    sendRpc(a, 'r1', 'exec', { command: 'x' });
    const res = await a.next(isResponse('r1'), 1000);
    expect(res).toEqual({ ch: 'rpc', id: 'r1', error: expect.objectContaining({ code: 'AGENT_OFFLINE' }) });
    expect(typeof res.error.message).toBe('string');
    expect(res.result).toBeUndefined();
  });

  test('中转端断开之后：请求立即收到 AGENT_OFFLINE', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    await A.close();
    await a.next(isStatus(false));
    sendRpc(a, 'r2', 'session.list', {});
    const res = await a.next(isResponse('r2'), 1000);
    expect(res.error.code).toBe('AGENT_OFFLINE');
  });
});

describe('gateway-routing / 中转端离线时明确告知客户端 / 请求进行中中转端掉线', () => {
  test.each([
    ['断线（不走关闭握手）', (c: TestConnection) => c.terminate()],
    ['正常关闭', (c: TestConnection) => void c.close()],
  ])('%s：未完成的请求以 AGENT_OFFLINE 结束，并收到 online=false', async (_name, drop) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    sendRpc(a, 'r1', 'exec', { command: 'slow' });
    sendRpc(a, 'r2', 'session.list', {});
    await A.next((f) => isRequest(f) && f.method === 'exec');
    await A.next((f) => isRequest(f) && f.method === 'session.list');

    drop(A);
    const [res1, res2, status] = await Promise.all([
      a.next(isResponse('r1')),
      a.next(isResponse('r2')),
      a.next(isStatus(false)),
    ]);
    expect(res1.error.code).toBe('AGENT_OFFLINE');
    expect(res2.error.code).toBe('AGENT_OFFLINE');
    expect(status).toEqual({ ch: 'ctl', type: 'agent_status', online: false });
  });
});

describe('gateway-routing / 中转端离线时明确告知客户端 / 中转端重新上线', () => {
  test('中转端掉线后重新连上：客户端收到 online=true', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    A.terminate();
    await a.next(isStatus(false));
    // 只看掉线之后才到的通知（连接时是否先发一次当前状态，规格没有规定）
    const mark = a.frames.length;

    const A2 = await gw.connectAgent('agent-a');
    const status = await waitFrameAfter(a, mark, isStatus());
    expect(status).toEqual({ ch: 'ctl', type: 'agent_status', online: true });

    // 重新上线后请求照常转发
    sendRpc(a, 'r1', 'session.list', {});
    const req = await A2.next(isRequest);
    A2.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await a.next(isResponse('r1'))).result).toEqual({ sessions: [] });
  });

  test('客户端先连上、中转端后上线：客户端收到 online=true', async () => {
    gw = await startTestGateway();
    const a = await gw.connectClient('client-agent-a');
    const mark = a.frames.length;
    await gw.connectAgent('agent-a');
    const status = await waitFrameAfter(a, mark, isStatus(true));
    expect(status).toEqual({ ch: 'ctl', type: 'agent_status', online: true });
  });
});
