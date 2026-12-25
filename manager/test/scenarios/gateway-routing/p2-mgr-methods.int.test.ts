// 场景测试（数据库模式）：gateway-routing / 使用端不能调管理端专用的方法；
// wire-protocol / 管理端专用的方法和保留的 cid / 使用端连接的 cid
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「使用端不能调管理端专用的方法」，
// specs/wire-protocol/spec.md「管理端专用的方法和保留的 cid」，design.md 决策 5（方法名以 agent. 开头的使用端请求，
// 在 METHODS 校验之前就回 UNKNOWN_METHOD，不转发）。保留的 cid 是 protocol 的 RESERVED_CID。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVm } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function aliceOnVmA(m: TestManager): Promise<{ A: TestConnection; alice: TestConnection }> {
  const a = await subWithVm(m, 'alice', PASSWORD, 'vm-a');
  const A = await mustConnectAgent(m, a.agentToken);
  const alice = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));
  return { A, alice };
}

describe('gateway-routing / 使用端不能调管理端专用的方法 / 使用端调开始授权', () => {
  test('使用端发 agent.signIn.start：收到 id 为 1、错误码 UNKNOWN_METHOD 的响应；中转端没有收到任何请求', async () => {
    tm = await startTestManager();
    const { A, alice } = await aliceOnVmA(tm);
    alice.send({ ch: 'rpc', id: '1', method: 'agent.signIn.start', params: {} });
    const res = await alice.next(isResponse('1'));
    expect(res.error?.code).toBe('UNKNOWN_METHOD');
    expect(res.result).toBeUndefined();
    await A.expectNoFrame(isRequest, 300);
    // 连接还开着，之后的普通请求照常转发
    sendRpc(alice, '2', 'session.list', {});
    const req = await A.next(isRequest);
    expect(req.method).toBe('session.list');
  });
});

describe('gateway-routing / 使用端不能调管理端专用的方法 / 使用端调取健康信息', () => {
  test('使用端发 agent.health：收到 UNKNOWN_METHOD；中转端没有收到任何请求', async () => {
    tm = await startTestManager();
    const { A, alice } = await aliceOnVmA(tm);
    alice.send({ ch: 'rpc', id: 'h1', method: 'agent.health', params: {} });
    const res = await alice.next(isResponse('h1'));
    expect(res.error?.code).toBe('UNKNOWN_METHOD');
    await A.expectNoFrame(isRequest, 300);
  });

  test('其他 agent. 开头的方法（含不在列表里的、带 cid 为 mgr 的）也都回 UNKNOWN_METHOD，不转发', async () => {
    tm = await startTestManager();
    const { A, alice } = await aliceOnVmA(tm);
    const methods = ['agent.signIn.submit', 'agent.signIn.cancel', 'agent.logout', 'agent.usage', 'agent.setReclaim', 'agent.whatever'];
    methods.forEach((m, i) => alice.send({ ch: 'rpc', id: `m${i}`, method: m, params: {}, cid: RESERVED_CID }));
    for (const [i, m] of methods.entries()) {
      const res = await alice.next(isResponse(`m${i}`));
      expect(res.error?.code, m).toBe('UNKNOWN_METHOD');
    }
    await A.expectNoFrame(isRequest, 300);
  });
});

describe('wire-protocol / 管理端专用的方法和保留的 cid / 使用端连接的 cid', () => {
  test('管理端接受了 100 条使用端连接：转发到中转端的请求里的 cid 都不是 mgr', async () => {
    const N = 100;
    // 每个身份的连接数上限默认 8，调大到能放下 100 条
    tm = await startTestManager({ settings: { 'limits.client.maxConnections': N + 10 } });
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(tm, a.agentToken);
    const seen = autoReply(A);
    const refresh = await tm.login('alice', PASSWORD);

    const conns: TestConnection[] = [];
    const BATCH = 10;
    for (let start = 0; start < N; start += BATCH) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(BATCH, N - start) }, async () => mustConnectClient(tm!, await tm!.ticket(refresh))),
      );
      conns.push(...batch);
    }
    expect(conns).toHaveLength(N);

    conns.forEach((c, i) => sendRpc(c, `r${i}`, 'session.list', {}));
    await Promise.all(conns.map((c, i) => c.next(isResponse(`r${i}`))));

    expect(seen).toHaveLength(N);
    const cids = seen.map((f) => f.cid as string);
    for (const cid of cids) {
      expect(typeof cid).toBe('string');
      expect(cid).not.toBe(RESERVED_CID);
    }
    // 每条连接一个 cid（cid 是路由用的，同一时刻不能重复）
    expect(new Set(cids).size).toBe(N);
  }, 30_000);
});
