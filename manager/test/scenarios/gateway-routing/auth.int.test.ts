// 场景测试：gateway-routing / 中转端连接鉴权、客户端连接鉴权和绑定
// 依据：specs/gateway-routing/spec.md；鉴权失败回 HTTP 401、不升级（manager/src/gateway.ts 的说明，design.md 决策 11）。
// token 都是测试网关现生成的假凭据。
import { afterEach, describe, expect, test } from 'vitest';
import { CLOSE_CODES } from '../../../src/gateway.ts';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, isResponse, sendRpc } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

// 形状和真 token 一样、但不在配置里的假 token
const WRONG_TOKEN = 'deepsea-wrong-token-0123456789abcdefghijklmnopqrstuv';

describe('gateway-routing / 中转端连接鉴权 / token 错误', () => {
  test('错误的 token：握手被拒绝（401），不建立 WebSocket', async () => {
    gw = await startTestGateway();
    const r = await gw.connect('/agent', WRONG_TOKEN);
    expect(r).toEqual({ ok: false, status: 401 });
  });

  test('没有 Authorization 头、不是 Bearer、Bearer 后为空：都被拒绝（401）', async () => {
    gw = await startTestGateway();
    expect(await gw.connect('/agent', undefined)).toEqual({ ok: false, status: 401 });
    expect(await gw.connect('/agent', undefined, { header: `Basic ${gw.agentToken('agent-a')}` })).toEqual({
      ok: false,
      status: 401,
    });
    expect(await gw.connect('/agent', undefined, { header: 'Bearer ' })).toEqual({ ok: false, status: 401 });
  });

  test('拿使用端 token 连中转端接入地址：被拒绝（401）', async () => {
    gw = await startTestGateway();
    const r = await gw.connect('/agent', gw.clientToken('client-agent-a'));
    expect(r).toEqual({ ok: false, status: 401 });
  });

  test('对照：正确的 token 能连上', async () => {
    gw = await startTestGateway();
    const r = await gw.connect('/agent', gw.agentToken('agent-a'));
    expect(r.ok).toBe(true);
  });
});

describe('gateway-routing / 中转端连接鉴权 / 同一台中转端重复连接', () => {
  test('新连接接入后旧连接被关闭，请求转给新连接', async () => {
    gw = await startTestGateway();
    const oldConn = await gw.connectAgent('agent-a');
    const newConn = await gw.connectAgent('agent-a');
    const info = await oldConn.closed;
    expect(info.code).toBe(CLOSE_CODES.replaced);
    expect(newConn.isOpen).toBe(true);

    const client = await gw.connectClient('client-agent-a');
    sendRpc(client, 'r1', 'session.list', {});
    const req = await newConn.next(isRequest);
    expect(req.method).toBe('session.list');
    newConn.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    const res = await client.next(isResponse('r1'));
    expect(res.result).toEqual({ sessions: [] });
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / token 错误', () => {
  test('错误的 token：握手被拒绝（401）', async () => {
    gw = await startTestGateway();
    expect(await gw.connect('/client', WRONG_TOKEN)).toEqual({ ok: false, status: 401 });
  });

  test('没有 Authorization 头、不是 Bearer：都被拒绝（401）', async () => {
    gw = await startTestGateway();
    expect(await gw.connect('/client', undefined)).toEqual({ ok: false, status: 401 });
    expect(await gw.connect('/client', undefined, { header: `Basic ${gw.clientToken('client-agent-a')}` })).toEqual({
      ok: false,
      status: 401,
    });
  });

  test('对照：正确的 token 能连上', async () => {
    gw = await startTestGateway();
    const r = await gw.connect('/client', gw.clientToken('client-agent-a'));
    expect(r.ok).toBe(true);
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / 拿中转端 token 连客户端接入地址', () => {
  test('中转端 token 连 /client：握手被拒绝（401）', async () => {
    gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
    expect(await gw.connect('/client', gw.agentToken('agent-a'))).toEqual({ ok: false, status: 401 });
    expect(await gw.connect('/client', gw.agentToken('agent-b'))).toEqual({ ok: false, status: 401 });
  });
});
