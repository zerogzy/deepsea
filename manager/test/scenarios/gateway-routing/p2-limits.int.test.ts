// 场景测试（数据库模式）：gateway-routing / 每条连接的接收速率有上限、每个使用端的并发连接数有上限
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「每条连接的接收速率有上限」的"同一子账号开两条连接"
// "超限时的日志"，「每个使用端的并发连接数有上限」的"被 429 拒绝的票据"；design.md 决策 5（令牌桶按 identity 共用，
// 各条连接各自暂停、各自恢复；连接数上限也按 identity 计；握手的检查顺序：authenticate → 连接数 → 升级）。
// 日志事件见 manager/src/log.ts（rate_limited：cid、path、kind；too_many_connections）。
//
// 限速设置用 startTestManager({settings}) 调小（键名见 manager/src/settings.ts）。字节的最大积累量不能小于 MAX_FRAME_BYTES。
//
// "读取的字节数合计不超过一份额度"的算法同 rate-limit.int.test.ts：t0 时一份额度的桶里至多"最大积累量"，之后每秒最多补
// "每秒补充量"。两条连接合计发出 total 时，最后一帧最早在 t0 + (total − 最大积累量) / 补充量 被处理，对应的响应不会更早到。
// 每条连接各有一份额度时，两条各自都没超过积累量，响应几乎立即回来。
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  autoReply,
  execRequestOfSize,
  handshakeOutcome,
  isResponse,
  mustConnectAgent,
  mustConnectClient,
  sendRpc,
  subWithVm,
  waitLogCount,
} from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
const MiB = 1024 * 1024;
// 计时断言的容差：只吸收计时器和时钟取整的误差，不放宽上限本身
const TIMER_SLACK_MS = 30;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** 已经收到的 RPC 响应个数（不消耗 next 的队列）。 */
const responsesSoFar = (conns: TestConnection[]): number => conns.reduce((n, c) => n + c.frames.filter((f) => isResponse()(f)).length, 0);

/** alice（vm-a）开两条连接，bob（vm-b）开一条；两台中转端都自动回复。 */
async function twoIdentities(m: TestManager): Promise<{ c1: TestConnection; c2: TestConnection; other: TestConnection; seenA: any[] }> {
  const a = await subWithVm(m, 'alice', PASSWORD, 'vm-a');
  const b = await subWithVm(m, 'bob', PASSWORD, 'vm-b');
  const A = await mustConnectAgent(m, a.agentToken);
  const B = await mustConnectAgent(m, b.agentToken);
  const seenA = autoReply(A);
  autoReply(B);
  const refresh = await m.login('alice', PASSWORD);
  const c1 = await mustConnectClient(m, await m.ticket(refresh));
  const c2 = await mustConnectClient(m, await m.ticket(refresh));
  const other = await mustConnectClient(m, await m.loginTicket('bob', PASSWORD));
  return { c1, c2, other, seenA };
}

describe('gateway-routing / 每条连接的接收速率有上限 / 同一子账号开两条连接', () => {
  test('字节数：两条连接共用一份额度，都不关闭、全部得到响应，合计读取不超过一份额度；另一个身份照常得到响应', async () => {
    const bytesBurst = MAX_FRAME_BYTES;
    // 补充量远低于超出的量：合计超出积累量 8 MiB，按 2 MiB/s 要 4 秒才补得回来。24 MiB 经 TLS 传到管理端本身要一段时间
    // （负载下更久），补充量大了会"边到边补"、根本没触发限速（rate-limit.int.test.ts 字节数用例踩过同一个坑）
    const bytesPerSec = 2 * MiB;
    tm = await startTestManager({
      settings: {
        'limits.client.bytesBurst': bytesBurst,
        'limits.client.bytesPerSec': bytesPerSec,
        'limits.client.framesBurst': 1000,
        'limits.client.framesPerSec': 1000,
      },
    });
    const { c1, c2, other, seenA } = await twoIdentities(tm);

    // 每条连接两帧各 6 MiB：每条 12 MiB，各自都没超过 16 MiB 的积累量；合计 24 MiB 超过了
    const per = [c1, c2].map((_, ci) => [1, 2].map((i) => execRequestOfSize(`c${ci + 1}-${i}`, `big-c${ci + 1}-${i}`, 6 * MiB)));
    const sizes = per.map((list) => list.reduce((s, t) => s + Buffer.byteLength(t), 0));
    for (const s of sizes) expect(s).toBeLessThan(bytesBurst);
    const total = sizes[0]! + sizes[1]!;
    expect(total).toBeGreaterThan(bytesBurst + bytesPerSec / 2);
    const minMs = ((total - bytesBurst) / bytesPerSec) * 1000;

    const t0 = performance.now();
    for (const t of per[0]!) c1.sendRaw(t);
    for (const t of per[1]!) c2.sendRaw(t);
    sendRpc(other, 'other-1', 'exec', { command: 'other-1' });

    // 另一个身份不受 alice 限速的影响
    expect((await other.next(isResponse('other-1'), 10_000)).result).toBeDefined();
    expect(responsesSoFar([c1, c2])).toBeLessThan(4);

    for (const [ci, c] of [c1, c2].entries()) {
      for (const i of [1, 2]) {
        const res = await c.next(isResponse(`c${ci + 1}-${i}`), minMs + 10_000);
        expect(res.result, `c${ci + 1}-${i}`).toBeDefined();
      }
    }
    const elapsed = performance.now() - t0;

    // 前提：确实超限了（字节数）
    await tm.waitForLog('rate_limited', (e) => e.kind === 'bytes', 1000);
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    // 每条连接内按发出的顺序转给中转端
    const order = seenA.map((f) => String(f.params?.command)).filter((c) => c.startsWith('big-'));
    expect(order.filter((c) => c.startsWith('big-c1'))).toEqual(['big-c1-1', 'big-c1-2']);
    expect(order.filter((c) => c.startsWith('big-c2'))).toEqual(['big-c2-1', 'big-c2-2']);
    expect(c1.isOpen).toBe(true);
    expect(c2.isOpen).toBe(true);
  }, 40_000);

  test('帧数：两条连接共用一份额度，都不关闭、全部得到响应，合计读取不超过一份额度', async () => {
    const framesBurst = 5;
    const framesPerSec = 10;
    tm = await startTestManager({ settings: { 'limits.client.framesBurst': framesBurst, 'limits.client.framesPerSec': framesPerSec } });
    const { c1, c2, other } = await twoIdentities(tm);

    // 每条 8 帧：各自一份额度时只要 (8 − 5) / 10 = 0.3 秒；共用一份时要 (16 − 5) / 10 = 1.1 秒
    const N = 8;
    const minMs = ((2 * N - framesBurst) / framesPerSec) * 1000;
    const t0 = performance.now();
    for (let i = 1; i <= N; i++) {
      sendRpc(c1, `c1-${i}`, 'exec', { command: `flood-c1-${i}` });
      sendRpc(c2, `c2-${i}`, 'exec', { command: `flood-c2-${i}` });
    }
    sendRpc(other, 'other-1', 'exec', { command: 'other-1' });
    expect((await other.next(isResponse('other-1'), 5000)).result).toBeDefined();

    for (const [ci, c] of [c1, c2].entries()) {
      const ids: string[] = [];
      for (let i = 0; i < N; i++) ids.push((await c.next(isResponse(), minMs + 5000)).id as string);
      expect(ids).toEqual(Array.from({ length: N }, (_, i) => `c${ci + 1}-${i + 1}`));
    }
    const elapsed = performance.now() - t0;
    // 前提：确实超限了（帧数）。小帧几毫秒内全部到达，超出的 11 帧要 1.1 秒才补得回来，负载下也一定超限
    await tm.waitForLog('rate_limited', (e) => e.kind === 'frames', 1000);
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(c1.isOpen).toBe(true);
    expect(c2.isOpen).toBe(true);
  }, 15_000);
});

// 第 1 轮审查 A4：最后一条连接断开后令牌桶要留到补满为止，否则断开重连就拿到一份新的额度
describe('gateway-routing / 每条连接的接收速率有上限 / 断开重连不重置额度（第 1 轮审查 A4）', () => {
  test('用完额度后断开、立即重连：新连接沿用没补满的额度，照样被限速', async () => {
    const framesBurst = 5;
    // 补满要 5 秒，远长于断开、换票据、重连的时间
    const framesPerSec = 1;
    tm = await startTestManager({ settings: { 'limits.client.framesBurst': framesBurst, 'limits.client.framesPerSec': framesPerSec } });
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    autoReply(await mustConnectAgent(tm, a.agentToken));
    const refresh = await tm.login('alice', PASSWORD);

    const c1 = await mustConnectClient(tm, await tm.ticket(refresh));
    for (let i = 1; i <= framesBurst; i++) sendRpc(c1, `a-${i}`, 'exec', { command: `a-${i}` });
    for (let i = 1; i <= framesBurst; i++) expect((await c1.next(isResponse(`a-${i}`), 5000)).result).toBeDefined();
    // 前提：正好一份积累量，没有超限
    expect(tm.logs().filter((e) => e.event === 'rate_limited')).toHaveLength(0);
    const drained = performance.now();

    const before = tm.logs().filter((e) => e.event === 'client_disconnected').length;
    await c1.close();
    await waitLogCount(tm, 'client_disconnected', before + 1);

    const c2 = await mustConnectClient(tm, await tm.ticket(refresh));
    // 前提：从用完到重连后开始发，补回的不到 4 个（补满要 5 秒），5 帧一定超限
    expect(performance.now() - drained).toBeLessThan(((framesBurst - 1) / framesPerSec) * 1000);
    for (let i = 1; i <= framesBurst; i++) sendRpc(c2, `b-${i}`, 'exec', { command: `b-${i}` });
    for (let i = 1; i <= framesBurst; i++) expect((await c2.next(isResponse(`b-${i}`), 10_000)).result).toBeDefined();
    await tm.waitForLog('rate_limited', (e) => e.kind === 'frames', 1000);
  }, 20_000);
});

describe('gateway-routing / 每条连接的接收速率有上限 / 超限时的日志', () => {
  test('使用端超过字节上限被暂停读取：日志有一条，写明连接、接入路径和超出的是字节数，不含帧内容和凭据', async () => {
    const bytesBurst = MAX_FRAME_BYTES;
    // 三帧各 6 MiB，合计 18 MiB，超出积累量 2 MiB。补充量取 512 KiB/s：超出的量要 4 秒才补得回来，远长于 18 MiB
    // 经 TLS 传到管理端的时间，负载下也仍然是超限的突发。原来取 8 MiB/s、两帧各 9 MiB 时，超出的 2 MiB 只要 250 ms
    // 就补回来，而一条 9 MiB 的帧传过去本身就要一两百毫秒以上，第二帧到达时额度常常已经够了，没有触发限速
    const bytesPerSec = 512 * 1024;
    const N = 3;
    const frameBytes = 6 * MiB;
    expect(N * frameBytes - bytesBurst).toBeGreaterThanOrEqual(4 * bytesPerSec);
    tm = await startTestManager({
      settings: {
        'limits.client.bytesBurst': bytesBurst,
        'limits.client.bytesPerSec': bytesPerSec,
        'limits.client.framesBurst': 1000,
        'limits.client.framesPerSec': 1000,
      },
    });
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(tm, a.agentToken);
    const seen = autoReply(A);
    const ticket = await tm.loginTicket('alice', PASSWORD);
    const c = await mustConnectClient(tm, ticket);

    const ids = Array.from({ length: N }, (_, i) => i + 1);
    for (const i of ids) c.sendRaw(execRequestOfSize(`b${i}`, `big-${i}`, frameBytes));
    // 超出的 2 MiB 按 512 KiB/s 要 4 秒补回，最后一帧的响应最早 4 秒后到
    for (const i of ids) expect((await c.next(isResponse(`b${i}`), 15_000)).result).toBeDefined();

    const entry = await tm.waitForLog('rate_limited', (e) => e.kind === 'bytes', 1000);
    expect(entry.cid).toBe(seen[0]!.cid);
    expect(entry.path).toBe('/client');
    const all = tm.logLines.join('\n');
    expect(all).not.toContain('aaaaaaaa');
    expect(all).not.toContain('big-1');
    expect(all).not.toContain(ticket);
    expect(c.isOpen).toBe(true);
  }, 30_000);
});

describe('gateway-routing / 每个使用端的并发连接数有上限 / 被 429 拒绝的票据', () => {
  test('一张票据握手被 429 拒绝，断开一条旧连接后再用同一张票据握手：HTTP 401；换一张新票据能连上', async () => {
    const max = 2;
    tm = await startTestManager({ settings: { 'limits.client.maxConnections': max } });
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const A = await mustConnectAgent(tm, a.agentToken);
    autoReply(A);
    const refresh = await tm.login('alice', PASSWORD);
    const conns: TestConnection[] = [];
    for (let i = 0; i < max; i++) conns.push(await mustConnectClient(tm, await tm.ticket(refresh)));

    const ticket = await tm.ticket(refresh);
    expect(handshakeOutcome(await tm.connectClient(ticket))).toEqual({ ok: false, status: 429 });
    // 已有的连接不受影响
    sendRpc(conns[0]!, 'r1', 'exec', { command: 'still-ok' });
    expect((await conns[0]!.next(isResponse('r1'))).result).toBeDefined();

    // 断开一条旧连接，等管理端处理完（client_disconnected）
    const before = tm.logs().filter((e) => e.event === 'client_disconnected').length;
    await conns[1]!.close();
    await waitLogCount(tm, 'client_disconnected', before + 1);

    // 同一张票据已经用过
    expect(handshakeOutcome(await tm.connectClient(ticket))).toEqual({ ok: false, status: 401 });
    // 对照：连接数已经腾出来了，新票据能连上
    const r = await tm.connectClient(await tm.ticket(refresh));
    expect(r.ok).toBe(true);
  });
});
