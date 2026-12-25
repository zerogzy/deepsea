// 场景测试（数据库模式）：gateway-routing / 客户端只能访问绑定的中转端
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「客户端只能访问绑定的中转端」的
// "子账号 A 连不上 B 的 VM""转发前发现分配关系不在了"；design.md 决策 5（转发前调 ownsNow，为假时不转发、以 4002 关闭）。
//
// "转发前发现分配关系不在了"用 tm.dropOwnerInMemory 模拟"分配关系改了、断开的通知还没执行"：它只改内存、不触发断开。
// 配置文件模式下的"两台中转端各绑一个客户端""客户端在帧里伪造路由字段"在 routing.int.test.ts，这里不动。
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { execResult, isRequest, isResponse, isRpc, mustConnectAgent, mustConnectClient, sendRpc, subWithVm, within } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
/** 等连接关闭的期限（本机回环上的关闭握手）。 */
const CLOSE_DEADLINE_MS = 1500;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

describe('gateway-routing / 客户端只能访问绑定的中转端 / 子账号 A 连不上 B 的 VM', () => {
  test('alice 的帧里带 vm-b 的 ID、bob 的 cid：请求只到 vm-a，vm-b 收不到任何帧，alice 收不到 vm-b 的响应和事件', async () => {
    tm = await startTestManager();
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const b = await subWithVm(tm, 'bob', PASSWORD, 'vm-b');
    const A = await mustConnectAgent(tm, a.agentToken);
    const B = await mustConnectAgent(tm, b.agentToken);
    const alice = await mustConnectClient(tm, await tm.loginTicket('alice', PASSWORD));
    const bob = await mustConnectClient(tm, await tm.loginTicket('bob', PASSWORD));

    // 先拿到 bob 在 vm-b 上的 cid、alice 在 vm-a 上的 cid
    sendRpc(bob, 'b1', 'session.list', {});
    const bReq = await B.next(isRequest);
    B.send({ ch: 'rpc', id: bReq.id, result: { sessions: [] } });
    await bob.next(isResponse('b1'));
    const bobCid = bReq.cid as string;
    sendRpc(alice, 'a0', 'session.list', {});
    const aReq0 = await A.next(isRequest);
    A.send({ ch: 'rpc', id: aReq0.id, result: { sessions: [] } });
    await alice.next(isResponse('a0'));
    const aliceCid = aReq0.cid as string;
    expect(aliceCid).not.toBe(bobCid);

    // alice 在帧的顶层和 params 里塞各种指向 vm-b、bob 的字段
    const bMark = B.frames.length;
    alice.send({
      ch: 'rpc',
      id: 'forged-1',
      method: 'exec',
      params: { command: 'forged', cid: bobCid, vmId: b.vmId, agentId: b.vmId, vm: 'vm-b', subAccountId: b.subId, user: 'bob' },
      cid: bobCid,
      vmId: b.vmId,
      agentId: b.vmId,
      vm: 'vm-b',
      target: b.vmId,
      subAccountId: b.subId,
      identity: `sub:${b.subId}`,
      user: 'bob',
    });

    const req = await A.next(isRequest);
    expect(req.params.command).toBe('forged');
    expect(req.cid).toBe(aliceCid);
    expect(JSON.stringify(req)).not.toContain(bobCid);
    await B.expectNoFrame(() => true, 300);
    expect(B.frames.slice(bMark)).toEqual([]);

    // vm-b 的中转端试图给 alice 发东西：带 alice 的 cid 的事件、用 vm-a 那边的请求 ID 回的响应。alice 都收不到
    B.send({ ch: 'session', sid: 's-b', seq: 1, msg: { type: 'assistant', from: 'vm-b' }, cid: aliceCid });
    B.send({ ch: 'rpc', id: req.id, result: execResult('from-vm-b'), cid: aliceCid });

    A.send({ ch: 'rpc', id: req.id, result: execResult('from-vm-a') });
    const res = await alice.next(isResponse('forged-1'));
    expect(res.result.stdout).toBe('from-vm-a');
    await alice.expectNoFrame((f) => JSON.stringify(f).includes('vm-b'), 300);
    // bob 也没收到 alice 的东西
    await bob.expectNoFrame(isRpc, 100);
  });
});

describe('gateway-routing / 客户端只能访问绑定的中转端 / 转发前发现分配关系不在了', () => {
  test('内存里的分配关系去掉后 alice 再发请求：请求没有转给中转端，这条连接以 4002 关闭', async () => {
    tm = await startTestManager();
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(tm, a.agentToken);
    const alice = await mustConnectClient(tm, await tm.loginTicket('alice', PASSWORD));

    // 对照：分配关系还在时请求照常转发
    sendRpc(alice, 'r0', 'session.list', {});
    const req0 = await A.next(isRequest);
    A.send({ ch: 'rpc', id: req0.id, result: { sessions: [] } });
    await alice.next(isResponse('r0'));

    tm.dropOwnerInMemory(a.vmId);
    // 前提：只改了内存、没有断开连接
    expect(alice.isOpen).toBe(true);

    sendRpc(alice, 'r1', 'exec', { command: 'after-drop' });
    const info = await within(alice.closed, CLOSE_DEADLINE_MS, 'alice closed');
    expect(info.code).toBe(WS_CLOSE_CODES.vmReclaimed);
    await A.expectNoFrame(isRequest, 300);
    expect(A.frames.some((f) => JSON.stringify(f).includes('after-drop'))).toBe(false);
  });

  // 第 1 轮审查 A6：流帧也要先过分配关系检查，不能因为流是在分配关系还在时打开的就直接转发
  test('打开上传流后内存里的分配关系去掉，alice 再发流帧：中转端收不到这个流帧，这条连接以 4002 关闭', async () => {
    tm = await startTestManager();
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(tm, a.agentToken);
    const alice = await mustConnectClient(tm, await tm.loginTicket('alice', PASSWORD));

    sendRpc(alice, 'up', 'fs.upload', { streamId: 1, path: '/tmp/deepsea-test-upload' });
    const open = await A.next((f) => isRequest(f) && (f as { method?: string }).method === 'fs.upload');
    A.send({ ch: 'rpc', id: open.id, result: {} });
    expect((await alice.next(isResponse('up'))).error).toBeUndefined();
    // 对照：分配关系还在时流帧照常转发
    alice.sendStream({ op: 'data', streamId: 1, data: new TextEncoder().encode('before-drop') });
    const before = await A.nextStream((f) => f.op === 'data' && f.streamId === 1);
    expect(Buffer.from((before as { data: Uint8Array }).data).toString('utf8')).toBe('before-drop');

    tm.dropOwnerInMemory(a.vmId);
    expect(alice.isOpen).toBe(true);

    alice.sendStream({ op: 'data', streamId: 1, data: new TextEncoder().encode('after-drop') });
    const info = await within(alice.closed, CLOSE_DEADLINE_MS, 'alice closed');
    expect(info.code).toBe(WS_CLOSE_CODES.vmReclaimed);
    await A.expectNoStream((f) => f.op === 'data' && Buffer.from((f as { data: Uint8Array }).data).toString('utf8') === 'after-drop', 300);
  });
});
