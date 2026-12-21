// 场景测试：gateway-routing / 每条连接的接收速率有上限
// 依据：specs/gateway-routing/spec.md；design.md 决策 11（令牌桶：每秒补充量、最大积累量；帧在解码前计入；
// 使用端超限 1008 关闭，中转端超限暂停读取）、决策 13（心跳）；日志事件见 manager/src/log.ts。
//
// 限速参数在测试里调小，让测试几秒内跑完。字节的最大积累量不能小于 MAX_FRAME_BYTES（配置校验）。
import { MAX_FRAME_BYTES } from '@moor/protocol';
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

describe('gateway-routing / 每条连接的接收速率有上限 / 使用端发帧过快', () => {
  test('帧数超限：连接以 1008 关闭，超限的帧不转发；另一个使用端照常得到响应', async () => {
    const framesBurst = 5;
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      // 补充量极小，测试期间实际不补充
      limits: { client: { framesBurst, framesPerSec: 0.001 } },
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    // c1 一口气发 framesBurst + 5 帧，同时 c2 发一个请求
    for (let i = 1; i <= framesBurst + 5; i++) sendRpc(c1, `f${i}`, 'exec', { command: `flood-${i}` });
    sendRpc(c2, 'other-1', 'exec', { command: 'other-1' });

    const info = await c1.closed;
    expect(info.code).toBe(CLOSE_CODES.rateLimited);
    expect(info.code).toBe(1008);
    const res = await c2.next(isResponse('other-1'));
    expect(res.result).toBeDefined();

    // 超过上限的帧（第 framesBurst+1 帧起）没有转给中转端
    await new Promise((r) => setTimeout(r, 200));
    const commands = seen.map((f) => f.params?.command as string);
    for (let i = framesBurst + 1; i <= framesBurst + 5; i++) expect(commands).not.toContain(`flood-${i}`);

    // 日志：连接、接入路径、超出的是帧数；不含帧内容
    const entry = await gw.waitForLog('rate_limited');
    expect(entry.path).toBe('/client');
    expect(entry.kind).toBe('frames');
    expect(typeof entry.cid).toBe('string');
    expect(gw.logLines.join('\n')).not.toContain('flood-');

    // c1 被关之后 c2 仍然正常
    sendRpc(c2, 'other-2', 'exec', { command: 'other-2' });
    expect((await c2.next(isResponse('other-2'))).result).toBeDefined();
    expect(c2.isOpen).toBe(true);
  });

  test('字节数超限：连接以 1008 关闭，超限的帧不转发；另一个使用端照常得到响应', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      // 字节最大积累量取允许的最小值；补充量很小，测试期间几乎不补充。帧数不限住。
      limits: { client: { bytesBurst: MAX_FRAME_BYTES, bytesPerSec: 1024, framesBurst: 1000, framesPerSec: 1000 } },
    });
    const A = await gw.connectAgent('agent-a');
    const seen = autoReply(A);
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    // 三帧各 6 MiB，合计 18 MiB，超过 16 MiB 的积累量；第三帧超限
    const size = 6 * MiB;
    for (let i = 1; i <= 3; i++) c1.sendRaw(execRequestOfSize(`b${i}`, `big-${i}`, size));
    sendRpc(c2, 'other-1', 'exec', { command: 'other-1' });

    const info = await within(c1.closed, 10_000, 'c1 closed');
    expect(info.code).toBe(1008);
    const res = await c2.next(isResponse('other-1'));
    expect(res.result).toBeDefined();

    await new Promise((r) => setTimeout(r, 200));
    expect(seen.map((f) => f.params?.command)).not.toContain('big-3');

    const entry = await gw.waitForLog('rate_limited');
    expect(entry.path).toBe('/client');
    expect(entry.kind).toBe('bytes');
    expect(typeof entry.cid).toBe('string');
    expect(gw.logLines.join('\n')).not.toContain('aaaaaaaa');
  }, 30_000);

  test('非法帧、二进制帧也计入帧数', async () => {
    const framesBurst = 3;
    gw = await startTestGateway({
      clients: [{ name: 'c1', agentId: 'agent-a' }],
      limits: { client: { framesBurst, framesPerSec: 0.001 } },
    });
    await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1');
    c1.sendRaw('not json');
    c1.sendRaw(new Uint8Array([1, 2, 3]), { binary: true });
    c1.sendRaw('{"ch":"nope"}');
    c1.sendRaw('still not json');
    const info = await c1.closed;
    expect(info.code).toBe(1008);
  });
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
    const bytesPerSec = 8 * MiB;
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

    expect(got).toEqual(Array.from({ length: N }, (_, i) => i + 1));
    expect(elapsed).toBeGreaterThanOrEqual(minMs - TIMER_SLACK_MS);
    expect(A.isOpen).toBe(true);
    const paused = await gw.waitForLog('agent_paused');
    expect(paused.kind).toBe('bytes');
  }, 30_000);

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
