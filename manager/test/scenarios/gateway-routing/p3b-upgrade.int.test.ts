// 场景测试（数据库模式）：wire-protocol / 管理端专用的方法和保留的 cid / 管理端不转发使用端发来的升级方法
// 依据：openspec/changes/p3b-vm-access/specs/wire-protocol/spec.md「管理端专用的方法和保留的 cid」（MODIFIED，加了
// agent.upgrade.begin、chunk、commit、abort）；design.md 决策 9「协议」。
// 做法同 p2-mgr-methods.int.test.ts：中转端用原始连接（mustConnectAgent）模拟，断言它没有收到任何请求；
// 参数照各方法合规的给，排除"参数不对"的干扰；最后发一个普通请求作对照，确认连接还开着、照常转发。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVm } from '../helpers.ts';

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

const PARAMS: Record<string, unknown> = {
  'agent.upgrade.begin': { version: '0123456789abcdef', size: 1000, sha256: 'a'.repeat(64) },
  'agent.upgrade.chunk': { offset: 0, data: 'AAAA' },
  'agent.upgrade.commit': {},
  'agent.upgrade.abort': {},
};

describe('wire-protocol / 管理端专用的方法和保留的 cid / 管理端不转发使用端发来的升级方法', () => {
  test('使用端发 agent.upgrade.begin：收到 UNKNOWN_METHOD；中转端没有收到任何请求；之后的普通请求照常转发', async () => {
    tm = await startTestManager();
    const { A, alice } = await aliceOnVmA(tm);
    alice.send({ ch: 'rpc', id: 'u1', method: 'agent.upgrade.begin', params: PARAMS['agent.upgrade.begin'] });
    const res = await alice.next(isResponse('u1'));
    expect(res.error?.code).toBe('UNKNOWN_METHOD');
    expect(res.result).toBeUndefined();
    await A.expectNoFrame(isRequest, 300);
    sendRpc(alice, 'u2', 'session.list', {});
    const req = await A.next(isRequest);
    expect(req.method).toBe('session.list');
  });

  test('begin、chunk、commit、abort 四个方法（不带 cid、带 cid 为 mgr 的）都回 UNKNOWN_METHOD，不转发', async () => {
    tm = await startTestManager();
    const { A, alice } = await aliceOnVmA(tm);
    const sent: { id: string; method: string }[] = [];
    for (const [i, method] of Object.keys(PARAMS).entries()) {
      alice.send({ ch: 'rpc', id: `p${i}`, method, params: PARAMS[method] });
      sent.push({ id: `p${i}`, method });
      alice.send({ ch: 'rpc', id: `q${i}`, method, params: PARAMS[method], cid: RESERVED_CID });
      sent.push({ id: `q${i}`, method });
    }
    for (const { id, method } of sent) {
      const res = await alice.next(isResponse(id));
      expect(res.error?.code, `${id} ${method}`).toBe('UNKNOWN_METHOD');
      expect(res.result, `${id} ${method}`).toBeUndefined();
    }
    await A.expectNoFrame(isRequest, 300);
    expect(A.frames.filter((f) => isRequest(f) && String(f.method).startsWith('agent.upgrade.'))).toHaveLength(0);
  });
});
