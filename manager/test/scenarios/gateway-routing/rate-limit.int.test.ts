// 场景测试：gateway-routing / 每条连接的接收速率有上限
// 依据：specs/gateway-routing/spec.md；P0 design.md 决策 11（令牌桶：每秒补充量、最大积累量；帧在解码前计入）、
// 决策 13（心跳）；P1b design.md 决策 8 第 1 条（使用端超限和中转端一样：暂停读取，令牌够了按序处理，不断开、不丢帧，
// 暂停期间不判心跳超时）；日志事件见 manager/src/log.ts（rate_limited / client_resumed、agent_paused / agent_resumed）。
//
// 限速参数在测试里调小，让测试几秒内跑完。字节的最大积累量不能小于 MAX_FRAME_BYTES（配置校验）。
//
// "读取速度不超过上限"的算法：t0 时桶里至多"最大积累量"，之后每秒最多补"每秒补充量"，所以到 t 时刻管理端至多处理
// 最大积累量 + 补充量 × t。发出的总量为 total 时，最后一帧最早在 t0 + (total − 最大积累量) / 补充量 被处理，
// 对应的响应不会更早到。
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { CLOSE_CODES } from '../../../src/gateway.ts';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, execRequestOfSize, execResult, isEvent, isRequest, isResponse, sendRpc, subscribe, within } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const MiB = 1024 * 1024;
// 计时断言的容差：只吸收计时器和时钟取整的误差，不放宽上限本身
const TIMER_SLACK_MS = 30;

/** 使用端已经收到的 RPC 响应个数（不消耗 next 的队列）。 */
const responsesSoFar = (frames: unknown[]): number => frames.filter((f) => isResponse()(f)).length;

describe('gateway-routing / 每条连接的接收速率有上限 / 使用端发帧过快', () => {
  test('帧数超限：连接不关闭，请求按发出的顺序全部转发并得到响应，读取速度不超过上限；另一个使用端照常得到响应', async () => {
    const framesBurst = 5;
    const framesPerSec = 10;
    const N = 15;
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      limits: { client: { framesBurst, framesPerSec } },
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    const minMs = ((N - framesBurst) / framesPerSec) * 1000;
    const t0 = performance.now();
    // c1 一口气发 N 帧（超过最大积累量），同时 c2 发一个请求
    for (let i = 1; i <= N; i++) sendRpc(c1, `f${i}`, 'exec', { command: `flood-${i}` });
    sendRpc(c2, 'other-1', 'exec', { command: 'other-1' });

    // 另一个使用端不受 c1 限速的影响：c2 得到响应时，c1 还没收齐全部响应
    expect((await c2.next(isResponse('other-1'))).result).toBeDefined();
    expect(responsesSoFar(c1.frames)).toBeLessThan(N);

    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const res = await c1.next(isResponse(), minMs + 5000);
      expect(res.result, `response ${String(res.id)}`).toBeDefined();
      ids.push(res.id as string);
    }
    const elapsed = performance.now() - t0;

    // 全部请求都得到了响应；读取速度不超过上限
    expect(ids).toEqual(Array.from({ length: N }, (_, i) => `f${i + 1}`));
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    // 按发出的顺序转给中转端
    const flood = seen.filter((f) => String(f.params?.command).startsWith('flood-'));
    expect(flood.map((f) => f.params.command)).toEqual(Array.from({ length: N }, (_, i) => `flood-${i + 1}`));
    const c1Cid = flood[0]!.cid as string;
    // 连接不关闭
    expect(c1.isOpen).toBe(true);

    // 日志：连接、接入路径、超出的是帧数；不含帧内容
    const entry = await gw.waitForLog('rate_limited');
    expect(entry.cid).toBe(c1Cid);
    expect(entry.path).toBe('/client');
    expect(entry.kind).toBe('frames');
    expect(gw.logLines.join('\n')).not.toContain('flood-');

    // 之后 c1、c2 都照常收发
    sendRpc(c1, 'after-1', 'exec', { command: 'after-1' });
    expect((await c1.next(isResponse('after-1'), 5000)).result).toBeDefined();
    sendRpc(c2, 'other-2', 'exec', { command: 'other-2' });
    expect((await c2.next(isResponse('other-2'))).result).toBeDefined();
    expect(c1.isOpen).toBe(true);
    expect(c2.isOpen).toBe(true);
  }, 20_000);

  test('字节数超限：连接不关闭，请求按发出的顺序全部转发并得到响应，读取速度不超过上限；另一个使用端照常得到响应', async () => {
    const bytesBurst = MAX_FRAME_BYTES;
    // 补充量远低于超出的量：超出积累量 8 MiB，要 4 秒才补得回来。负载下这批帧到达管理端慢一些（实测超过 1 秒），
    // 也仍然是超限的突发，不会因为边到边补而根本没触发限速
    const bytesPerSec = 2 * MiB;
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      // 字节最大积累量取允许的最小值；帧数不限住
      limits: { client: { bytesBurst, bytesPerSec, framesBurst: 1000, framesPerSec: 1000 } },
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    // 四帧各 6 MiB，合计 24 MiB，超过 16 MiB 的积累量
    const N = 4;
    const texts = Array.from({ length: N }, (_, i) => execRequestOfSize(`b${i + 1}`, `big-${i + 1}`, 6 * MiB));
    const total = texts.reduce((s, t) => s + Buffer.byteLength(t), 0);
    expect(total).toBeGreaterThan(bytesBurst + bytesPerSec / 2);
    const minMs = ((total - bytesBurst) / bytesPerSec) * 1000;

    const t0 = performance.now();
    for (const t of texts) c1.sendRaw(t);
    sendRpc(c2, 'other-1', 'exec', { command: 'other-1' });

    expect((await c2.next(isResponse('other-1'), 10_000)).result).toBeDefined();
    expect(responsesSoFar(c1.frames)).toBeLessThan(N);

    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const res = await c1.next(isResponse(), minMs + 10_000);
      expect(res.result, `response ${String(res.id)}`).toBeDefined();
      ids.push(res.id as string);
    }
    const elapsed = performance.now() - t0;
    const big = seen.filter((f) => String(f.params?.command).startsWith('big-'));

    // 前提：确实超限了（字节数）。日志带连接、接入路径和超出的种类，不含帧内容
    const entry = await gw.waitForLog('rate_limited', (e) => e.kind === 'bytes', 1000);
    expect(entry.cid).toBe(big[0]!.cid);
    expect(entry.path).toBe('/client');
    expect(gw.logLines.join('\n')).not.toContain('aaaaaaaa');

    expect(ids).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(big.map((f) => f.params.command)).toEqual(['big-1', 'big-2', 'big-3', 'big-4']);
    expect(c1.isOpen).toBe(true);
  }, 40_000);

  test('非法帧、二进制帧也计入帧数：后面的合法请求要等令牌补充才被处理，连接不关闭', async () => {
    const framesBurst = 3;
    const framesPerSec = 4;
    gw = await startTestGateway({
      clients: [{ name: 'c1', agentId: 'agent-a' }],
      limits: { client: { framesBurst, framesPerSec } },
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');

    // 六条非法帧（不是 JSON 的文本、不合格的二进制、形状不对的 JSON），之后一条合法请求
    const junk: Array<[string | Uint8Array, boolean]> = [
      ['not json', false],
      [new Uint8Array([1, 2, 3]), true],
      ['{"ch":"nope"}', false],
      ['still not json', false],
      [new Uint8Array([9, 9]), true],
      ['[]', false],
    ];
    const total = junk.length + 1;
    // 非法帧计入帧数时，合法请求是第 total 帧，最早在 (total − framesBurst) / framesPerSec 秒后被处理；
    // 不计入时它会立即被处理
    const minMs = ((total - framesBurst) / framesPerSec) * 1000;
    expect(minMs).toBeGreaterThanOrEqual(500);

    const t0 = performance.now();
    for (const [data, binary] of junk) c1.sendRaw(data, { binary });
    sendRpc(c1, 'legal-1', 'exec', { command: 'legal-1' });
    const res = await c1.next(isResponse('legal-1'), minMs + 5000);
    const elapsed = performance.now() - t0;

    expect(res.result).toBeDefined();
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(seen.map((f) => f.params?.command)).toEqual(['legal-1']);
    expect(c1.isOpen).toBe(true);

    const entry = await gw.waitForLog('rate_limited');
    expect(entry.path).toBe('/client');
    expect(entry.kind).toBe('frames');
    expect(gw.logLines.join('\n')).not.toContain('still not json');
  }, 15_000);

  // 使用端不回 pong（autoPong: false），所以它除了下面主动发的帧之外不给管理端任何数据。
  const heartbeat = { intervalMs: 100, timeoutMs: 400 };

  test('对照：不回 pong、不发数据、没被限速的使用端在心跳超时后被关闭', async () => {
    gw = await startTestGateway({ heartbeat, clients: [{ name: 'c1', agentId: 'agent-a' }] });
    await gw.connectAgent('agent-a');
    const t0 = performance.now();
    const c1 = await gw.connectClient('c1', { autoPong: false });
    const info = await within(c1.closed, heartbeat.timeoutMs + heartbeat.intervalMs + 2000, 'client closed by heartbeat');
    const elapsed = performance.now() - t0;
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);
    expect(elapsed).toBeGreaterThanOrEqual(heartbeat.timeoutMs - TIMER_SLACK_MS);
  });

  test('暂停读取期间管理端不判使用端心跳超时', async () => {
    // 每秒补 2 帧、最多积累 1 帧：再发 4 个请求要暂停约 1.5 秒，远超 timeoutMs
    const framesPerSec = 2;
    const framesBurst = 1;
    const N = 4;
    gw = await startTestGateway({ heartbeat, clients: [{ name: 'c1', agentId: 'agent-a' }], limits: { client: { framesPerSec, framesBurst } } });
    const A = await gw.connectAgent('agent-a');
    autoReply(A);
    const c1 = await gw.connectClient('c1', { autoPong: false });
    let closedAt: number | undefined;
    void c1.closed.then(() => {
      closedAt = performance.now();
    });

    const minMs = ((N - framesBurst) / framesPerSec) * 1000;
    expect(minMs).toBeGreaterThan(heartbeat.timeoutMs * 3);
    const t0 = performance.now();
    for (let i = 1; i <= N; i++) sendRpc(c1, `p${i}`, 'exec', { command: `paused-${i}` });
    const ids: string[] = [];
    for (let i = 0; i < N; i++) ids.push((await c1.next(isResponse(), minMs + 5000)).id as string);
    const allDelivered = performance.now();
    // 前提：确实因限速暂停了比心跳超时长得多的时间
    expect(allDelivered - t0).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(ids).toEqual(['p1', 'p2', 'p3', 'p4']);

    // 暂停的约 1.5 秒里使用端没有回过 pong，但连接没有被关
    expect(closedAt).toBeUndefined();
    expect(c1.isOpen).toBe(true);
    const paused = await gw.waitForLog('rate_limited');
    expect(paused.path).toBe('/client');
    expect(paused.kind).toBe('frames');

    // 恢复读取后重新计时：使用端仍然不回 pong，于是在恢复之后才因心跳超时被关闭
    const info = await within(c1.closed, heartbeat.timeoutMs + heartbeat.intervalMs + 2000, 'client closed by heartbeat after resume');
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);
    expect(closedAt!).toBeGreaterThanOrEqual(allDelivered);
  }, 15_000);
});

describe('gateway-routing / 每条连接的接收速率有上限 / 一条最大的帧不触发限速', () => {
  test('大小正好等于 MAX_FRAME_BYTES 的合法请求照常转发，连接不关闭', async () => {
    gw = await startTestGateway({
      // 字节最大积累量取允许的最小值（正好一帧），补充量很小
      limits: { client: { bytesBurst: MAX_FRAME_BYTES, bytesPerSec: 1024 } },
    });
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');

    const text = execRequestOfSize('max-1', 'max', MAX_FRAME_BYTES);
    expect(Buffer.byteLength(text)).toBe(MAX_FRAME_BYTES);
    a.sendRaw(text);

    const req = await A.next(isRequest, 15_000);
    expect(req.method).toBe('exec');
    expect(req.params.command).toBe('max');
    // 内容完整转发
    expect(req.params.stdin).toBe(JSON.parse(text).params.stdin);
    A.send({ ch: 'rpc', id: req.id, result: execResult('ok') });
    const res = await a.next(isResponse('max-1'));
    expect(res.result.stdout).toBe('ok');
    await a.expectNoFrame(() => false, 200);
    expect(a.isOpen).toBe(true);
  }, 30_000);
});

describe('gateway-routing / 每条连接的接收速率有上限 / 中转端发帧过快', () => {
  test('帧数超限：连接不断开，事件按序全部送达，接收速度不超过上限', async () => {
    const framesPerSec = 20;
    const framesBurst = 5;
    const N = 25;
    gw = await startTestGateway({ limits: { agent: { framesPerSec, framesBurst } } });
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');

    // 管理端在 t0 时桶里至多 framesBurst 个令牌，第 N 帧最早在 t0 + (N - framesBurst) / framesPerSec 秒被处理
    const minMs = ((N - framesBurst) / framesPerSec) * 1000;
    const t0 = performance.now();
    for (let seq = 1; seq <= N; seq++) A.send({ ch: 'session', sid: 's1', seq, msg: { type: 'assistant', n: seq }, cid });

    const got: number[] = [];
    for (let i = 0; i < N; i++) got.push((await a.next(isEvent('s1'), minMs + 5000)).seq as number);
    const elapsed = performance.now() - t0;

    expect(got).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(A.isOpen).toBe(true);
    const paused = await gw.waitForLog('agent_paused');
    expect(paused.agentId).toBe('agent-a');
    expect(paused.kind).toBe('frames');
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);
  }, 15_000);

  test('字节数超限：连接不断开，事件按序全部送达，接收速度不超过上限', async () => {
    const bytesBurst = MAX_FRAME_BYTES;
    // 补充量远低于超出的量（理由同使用端的字节数用例）：超出积累量约 8 MiB，要约 4 秒才补得回来
    const bytesPerSec = 2 * MiB;
    const N = 24;
    gw = await startTestGateway({ limits: { agent: { bytesBurst, bytesPerSec } } });
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');

    const pad = 'p'.repeat(MiB);
    const frames = Array.from({ length: N }, (_, i) =>
      JSON.stringify({ ch: 'session', sid: 's1', seq: i + 1, msg: { type: 'assistant', pad }, cid }),
    );
    const total = frames.reduce((s, f) => s + Buffer.byteLength(f), 0);
    expect(total).toBeGreaterThan(bytesBurst + bytesPerSec / 2);
    const minMs = ((total - bytesBurst) / bytesPerSec) * 1000;

    const t0 = performance.now();
    for (const f of frames) A.sendRaw(f);
    const got: number[] = [];
    for (let i = 0; i < N; i++) got.push((await a.next(isEvent('s1'), minMs + 10_000)).seq as number);
    const elapsed = performance.now() - t0;

    // 前提：确实超限了（字节数）
    const paused = await gw.waitForLog('agent_paused', (e) => e.kind === 'bytes', 1000);
    expect(paused.agentId).toBe('agent-a');

    expect(got).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(A.isOpen).toBe(true);
  }, 40_000);

  // 中转端不回 pong（autoPong: false），所以它除了下面主动发的帧之外不给管理端任何数据。
  // 对照测试先确认：这样的中转端不暂停时，心跳超时确实会把它关掉。
  const heartbeat = { intervalMs: 100, timeoutMs: 400 };

  test('对照：不回 pong、不发数据、没被限速的中转端在心跳超时后被关闭', async () => {
    gw = await startTestGateway({ heartbeat });
    const t0 = performance.now();
    const A = await gw.connectAgent('agent-a', { autoPong: false });
    const info = await within(A.closed, heartbeat.timeoutMs + heartbeat.intervalMs + 2000, 'agent closed by heartbeat');
    const elapsed = performance.now() - t0;
    // 没收到关闭帧（管理端直接断开）时 ws 报 1006
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);
    expect(elapsed).toBeGreaterThanOrEqual(heartbeat.timeoutMs - TIMER_SLACK_MS);
  });

  test('暂停读取期间管理端不判中转端心跳超时', async () => {
    // 每秒补 2 帧、最多积累 1 帧：桶里至多 1 帧，再发 4 个事件要暂停约 1.5 秒，远超 timeoutMs
    const framesPerSec = 2;
    const framesBurst = 1;
    const N = 4;
    gw = await startTestGateway({ heartbeat, limits: { agent: { framesPerSec, framesBurst } } });
    const A = await gw.connectAgent('agent-a', { autoPong: false });
    let closedAt: number | undefined;
    void A.closed.then(() => {
      closedAt = performance.now();
    });
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');

    const minMs = ((N - framesBurst) / framesPerSec) * 1000;
    expect(minMs).toBeGreaterThan(heartbeat.timeoutMs * 3);
    const t0 = performance.now();
    for (let seq = 1; seq <= N; seq++) A.send({ ch: 'session', sid: 's1', seq, msg: { type: 'assistant' }, cid });
    const got: number[] = [];
    for (let i = 0; i < N; i++) got.push((await a.next(isEvent('s1'), minMs + 5000)).seq as number);
    const allDelivered = performance.now();
    expect(allDelivered - t0).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(got).toEqual([1, 2, 3, 4]);

    // 暂停的约 1.5 秒里中转端没有回过 pong，但连接没有被关
    expect(closedAt).toBeUndefined();
    expect(A.isOpen).toBe(true);
    const paused = await gw.waitForLog('agent_paused');
    expect(paused.agentId).toBe('agent-a');
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);

    // 恢复读取后重新计时：中转端仍然不回 pong，于是在恢复之后才因心跳超时被关闭
    const info = await within(A.closed, heartbeat.timeoutMs + heartbeat.intervalMs + 2000, 'agent closed by heartbeat after resume');
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);
    expect(closedAt!).toBeGreaterThanOrEqual(allDelivered);
  }, 15_000);
});
