// 场景测试（Linux 专有）：gateway-routing / 发送积压在减少的连接不按心跳判超时 / 慢链路上的大量数据
// 在开发 VM 里跑（pnpm test:vm）。同一需求的「积压不动时照常超时」在 flow-control.int.test.ts（各平台都跑）。
// 依据：specs/gateway-routing/spec.md；P1b design.md 决策 8 第 4 条（心跳检查时积压比上次少算作有回应）、
// 决策 15（慢的对端）。
//
// 为什么只在 Linux 上跑：这个场景要求管理端"看得到"发给使用端的积压在慢慢减少。Windows 上只要内核发送缓冲
// 还有空，一次 send 不论多大都整个收下；使用端一开始读，管理端排着的 send 就全部被内核收走，管理端的积压
// （bufferedAmount）立刻归零，之后一直是 0，看不到"减少"。Windows 本机实测：管理端这一侧对使用端的积压在慢读
// 开始时是 8195 KiB，约 125 ms 后变成 0 并一直保持，剩下的 8 MiB 多都在内核里，于是连接在约 2 秒时被心跳超时
// 断开——不管实现对不对。Linux 内核的发送缓冲有上限，排不下的数据留在管理端进程里，积压随着对端读取逐步减少。
//
// 前提：推到管理端自己报出积压为止（中转端收到 client_flow paused:true，即管理端这一侧的积压达到 8 MiB），
// 再断言"数据比心跳超时更久才送完"，然后才断言连接不断、数据全部送达。
// 发数据每帧之间等 10 ms，让每一帧都是单独的一次 send（同一时刻连发会被合成一次大的 send）。
//
// 规格的 WHEN 还要求：内核缓冲着的数据被读走期间，管理端这一侧的积压有一段时间不动，但不超过 4 倍心跳超时。
// 测试观察管理端的积压来确认这一条：截住管理端 TLS 服务器接受的连接，按对端端口找到发给 c1 的那条，每 20 ms
// 读一次它的 writableLength（ws 的 bufferedAmount 就是它，本测试不用压缩）。只读，不改任何东西。
// 开发 VM 实测（任务 5.1）：读速约 1.6 MiB/s 时积压停了约 1.9 秒没变。
//
// 上面说的"不动"只指积压已经减少过之后：同一需求的「积压不动时照常超时」说，从来没有积压减少过时心跳超时后就
// 断开。所以第一次减少之前，c1 不能停止发数据太久。开发 VM 实测：开始慢读后第一次减少在约 650 ms，整套并行、
// 负载高时会晚于心跳超时，连接按那一支被断开。因此第一个用例里 c1 的小请求一直发到采样看到第一次减少才停，
// "第一次减少不晚于 c1 最后发数据之后心跳超时减一个检查间隔"作为前提断言；"不动"的最长一段从第一次减少算起，
// "数据比心跳超时更久才送完"从 c1 最后一次发数据算起。
import { Server as TlsServer } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { CLIENT_FLOW_PAUSE_BYTES, STALLED_BACKLOG_TIMEOUT_FACTOR } from '../../../src/gateway.ts';
import { startTestGateway, underlyingSocket } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, isEvent, isResponse, sendRpc, sleep, subscribe, within } from '../helpers.ts';

let gw: TestGateway | undefined;
const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) c();
  await gw?.close();
  gw = undefined;
});

const MiB = 1024 * 1024;
const KiB = 1024;
// 计时断言的容差：只吸收计时器和时钟取整的误差
const TIMER_SLACK_MS = 30;
const BIG_LIMITS = { bytesPerSec: 1024 * MiB, bytesBurst: 1024 * MiB, framesPerSec: 10_000, framesBurst: 10_000 };
// 最多推这么多；必须低于发送积压上限（32 MiB），免得连接因积压超限被断开
const MAX_PUSH_BYTES = 24 * MiB;

/** 中转端收到的 client_flow。 */
const isClientFlow =
  (cid: string, paused: boolean) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'client_flow' && f.cid === cid && f.paused === paused;

/** 中转端收到的 client_gone。 */
const isClientGone = (cid: string) => (f: ReceivedFrame): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'client_gone' && f.cid === cid;

/** 轮询到条件成立，超时报错。 */
async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(10);
  }
}

function eventText(cid: string, sid: string, seq: number, padBytes: number): string {
  return JSON.stringify({ ch: 'session', sid, seq, msg: { type: 'assistant', pad: 'p'.repeat(padBytes) }, cid });
}

/**
 * 按块慢读：每读到 bytesPerTick 字节就暂停底层 socket，pauseMs 后再恢复。返回停止函数：默认恢复正常读取，
 * 传 false 时停在暂停状态（完全不读）。
 *
 * 不用 test-kit 的 readSlowly：它按时间窗口暂停、恢复，恢复的几毫秒里能读走好几 MiB，慢不下来（开发 VM 实测：
 * resumeMs 5、pauseMs 100 时，推到管理端报出积压的那些数据 741 ms 就送完了，不到心跳超时）。
 * 按块读时每块约 16 KiB（一个 TLS 记录）。
 */
function readChunkByChunk(conn: TestConnection, pauseMs: number, bytesPerTick: number): (resume?: boolean) => void {
  const sock = underlyingSocket(conn);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let readThisTick = 0;
  const onData = (chunk: Buffer): void => {
    if (stopped) return;
    readThisTick += chunk.length;
    if (readThisTick < bytesPerTick) return;
    readThisTick = 0;
    sock.pause();
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        if (!stopped) sock.resume();
      }, pauseMs);
    }
  };
  sock.on('data', onData);
  sock.resume();
  const stop = (resume = true): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    sock.off('data', onData);
    if (resume) sock.resume();
    else sock.pause();
  };
  cleanups.push(() => stop());
  return stop;
}

describe('gateway-routing / 发送积压在减少的连接不按心跳判超时 / 慢链路上的大量数据（Linux）', () => {
  // 截住管理端接受的 TLS 连接（只为读它们的 writableLength）
  const serverSockets: TLSSocket[] = [];
  const originalEmit = TlsServer.prototype.emit;
  beforeAll(() => {
    TlsServer.prototype.emit = function (this: TlsServer, event: string | symbol, ...args: unknown[]): boolean {
      if (event === 'secureConnection') serverSockets.push(args[0] as TLSSocket);
      return originalEmit.call(this, event, ...args);
    } as typeof originalEmit;
  });
  afterAll(() => {
    TlsServer.prototype.emit = originalEmit;
  });

  const heartbeat = { intervalMs: 250, timeoutMs: 1500 };
  const PAD = 256 * KiB;

  interface Prepared {
    A: TestConnection;
    c1: TestConnection;
    cid: string;
    events: number;
    framesAtPause: number;
    /** c1 最后一次发数据的时间。 */
    lastClientData: number;
    /** 管理端这一侧发给 c1 的积压采样：[performance.now()，字节数]，连接销毁之后不再采样。 */
    samples: Array<[number, number]>;
    stopSampling(): void;
    /** 中转端收到 c1 的 client_gone 的时间（还没收到时 undefined）。 */
    goneAt(): number | undefined;
  }

  /**
   * 准备：c1 暂停读取，中转端每 10 ms 推一条 256 KiB 的事件，直到管理端报出对 c1 的积压；c2 的探测请求得到响应
   * 说明管理端已经处理完推来的全部事件。准备期间 c1 每 100 ms 发一个小请求，免得准备阶段就被心跳超时断开，
   * 准备完最后发一个后停止——之后 c1 不发任何数据（autoPong 也关了）。然后开始采样管理端这一侧的积压。
   *
   * keepSending 为 true 时，准备完不停这个小请求，由调用方用 stopKeepalive() 停下（返回 c1 最后一次发数据的时间）。
   */
  async function prepare(opts: { keepSending?: boolean } = {}): Promise<Prepared & { stopKeepalive(): number }> {
    const keepSending = opts.keepSending === true;
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      limits: { client: BIG_LIMITS, agent: BIG_LIMITS },
      heartbeat,
    });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1', { autoPong: false });
    const c2 = await gw.connectClient('c2');
    const cid = await subscribe(c1, A, 's1');
    autoReply(A);

    // 准备：c1 暂停读取，中转端每 10 ms 推一条 256 KiB 的事件，直到管理端报出对 c1 的积压；c2 的探测请求得到响应
    // 说明管理端已经处理完推来的全部事件。准备期间 c1 每 100 ms 发一个小请求，免得准备阶段就被心跳超时断开。
    underlyingSocket(c1).pause();
    const framesAtPause = c1.frames.length;
    let n = 0;
    let lastClientData = performance.now();
    const keepalive = (): void => {
      n++;
      sendRpc(c1, `ka-${n}`, 'session.list', {});
      lastClientData = performance.now();
    };
    const timer = setInterval(keepalive, 100);
    cleanups.push(() => clearInterval(timer));
    let events = 0;
    let pushed = 0;
    try {
      while (!A.frames.some(isClientFlow(cid, true)) && pushed < MAX_PUSH_BYTES) {
        events++;
        const text = eventText(cid, 's1', events, PAD);
        pushed += Buffer.byteLength(text);
        A.sendRaw(text);
        await sleep(10);
      }
      await A.next(isClientFlow(cid, true), 2000).catch(() => undefined);
      sendRpc(c2, 'probe', 'session.list', {});
      await c2.next(isResponse('probe'), 10_000);
    } finally {
      if (!keepSending) clearInterval(timer);
    }
    if (!keepSending) keepalive();
    // 前提：管理端这一侧对 c1 的积压达到过 8 MiB（管理端自己报的），而 c1 一帧也没读到
    expect(A.frames.some(isClientFlow(cid, true)), `推了 ${pushed} 字节，管理端仍没报出对 c1 的积压`).toBe(true);
    expect(pushed).toBeGreaterThanOrEqual(CLIENT_FLOW_PAUSE_BYTES);
    expect(c1.frames.length).toBe(framesAtPause);

    let goneAt: number | undefined;
    void A.next(isClientGone(cid), 120_000).then(
      () => (goneAt = performance.now()),
      () => undefined,
    );

    // 管理端这一侧发给 c1 的积压，连接销毁之后不再采样
    const port = underlyingSocket(c1).localPort;
    const serverSock = serverSockets.find((x) => x.remotePort === port);
    expect(serverSock, 'server-side socket of c1').toBeDefined();
    const samples: Array<[number, number]> = [];
    const sampler = setInterval(() => {
      if (!serverSock!.destroyed) samples.push([performance.now(), serverSock!.writableLength]);
    }, 20);
    cleanups.push(() => clearInterval(sampler));

    const stopKeepalive = (): number => {
      clearInterval(timer);
      return lastClientData;
    };
    return { A, c1, cid, events, framesAtPause, lastClientData, samples, stopSampling: () => clearInterval(sampler), goneAt: () => goneAt, stopKeepalive };
  }

  test('使用端慢读、不回心跳也不发数据：积压在减少期间连接不断开，数据全部送达', async () => {
    const { c1, events, samples, stopSampling, goneAt, stopKeepalive } = await prepare({ keepSending: true });

    // 开始慢读：每 10 ms 读一块（约 16 KiB）。c1 的小请求先接着发，直到采样里看到管理端这一侧的积压第一次减少
    const t0 = performance.now();
    const stop = readChunkByChunk(c1, 10, 16 * KiB);

    const got: number[] = [];
    let receiveError: unknown;
    let receiving = true;
    const received = (async () => {
      try {
        for (let i = 0; i < events; i++) got.push((await c1.next(isEvent('s1'), 30_000)).seq as number);
      } catch (e) {
        receiveError = e;
      }
      receiving = false;
      return performance.now();
    })();
    const isDecrease = (i: number): boolean => i > 0 && samples[i]![0] > t0 && samples[i]![1] < samples[i - 1]![1];
    const firstDecreaseIndex = (): number => samples.findIndex((_, i) => isDecrease(i));
    const waitDeadline = t0 + 20_000;
    while (firstDecreaseIndex() < 0 && receiving && performance.now() < waitDeadline) await sleep(5);
    // 从这里起 c1 不发任何数据（autoPong 也关了），只慢慢读
    const lastClientData = stopKeepalive();
    const endAt = await received;
    stopSampling();
    stop();

    // 前提（规格「积压不动时照常超时」的后半句：从来没有积压减少过时，心跳超时后就断开）：c1 停止发数据之后，
    // 管理端最迟要在心跳超时到时之前已经记下过一次积压减少，否则就是那一支，不是本场景。管理端每 intervalMs
    // 才检查一次，减少最晚在发生后一个检查间隔被记下，所以要求第一次减少不晚于 c1 最后发数据之后
    // 心跳超时减一个检查间隔（采样看到的时间只会比实际晚，按它算更严）。按上面的做法，第一次减少在 c1 停止
    // 发数据之前，这一条必然成立；这里显式检查，免得输入被改坏
    const firstIdx = firstDecreaseIndex();
    expect(firstIdx, `慢读 ${Math.round(performance.now() - t0)} ms 内管理端的积压没有减少，输入不符合场景`).toBeGreaterThan(0);
    const firstDecrease = samples[firstIdx]![0];
    expect(
      firstDecrease - lastClientData,
      `管理端的积压第一次减少在 c1 停止发数据之后 ${Math.round(firstDecrease - lastClientData)} ms，可能晚于心跳超时，输入不符合场景`,
    ).toBeLessThan(heartbeat.timeoutMs - heartbeat.intervalMs);

    // 前提（规格 WHEN）：积压不动的最长一段不超过 4 倍心跳超时。从第一次减少算到送完（或连接断开）为止，
    // 两次减少之间、以及最后一次减少到结束，都算"不动"的一段（第一次减少之前 c1 一直在发数据，受心跳超时约束，
    // 由上一条前提管）。管理端按"最近一次减少"计 4 倍心跳超时，从第一次减少算起覆盖了 c1 停止发数据之后的全部时间
    expect(samples.length).toBeGreaterThan(10);
    let lastDecrease = firstDecrease;
    let longestStall = 0;
    for (let i = firstIdx + 1; i < samples.length; i++) {
      if (isDecrease(i)) {
        longestStall = Math.max(longestStall, samples[i]![0] - lastDecrease);
        lastDecrease = samples[i]![0];
      }
    }
    longestStall = Math.max(longestStall, endAt - lastDecrease);
    expect(longestStall, '积压不动的一段超过了 4 倍心跳超时，输入不符合场景').toBeLessThanOrEqual(STALLED_BACKLOG_TIMEOUT_FACTOR * heartbeat.timeoutMs);
    // 前提：c1 停止发数据之后，数据要比心跳超时更久才送完（留一倍余量）。没送完就断开时，至少到断开还没送完，
    // 这一条不另外判
    if (receiveError === undefined) {
      expect(endAt - lastClientData, '停止发数据之后数据送得太快，覆盖不到心跳超时').toBeGreaterThan(2 * (heartbeat.timeoutMs + heartbeat.intervalMs));
    }

    // 数据全部送达，按顺序
    expect(receiveError, `送达 ${got.length}/${events} 条后出错，${Math.round(endAt - t0)} ms`).toBeUndefined();
    expect(got).toEqual(Array.from({ length: events }, (_, i) => i + 1));
    // 送达之前管理端没有断开它：没有通知中转端 client_gone；之后片刻连接仍然开着
    // （管理端要是早先发了关闭帧，关闭帧排在数据后面，读完数据马上就会关）
    expect(goneAt()).toBeUndefined();
    await sleep(150);
    expect(c1.isOpen).toBe(true);
    expect(goneAt()).toBeUndefined();
  }, 90_000);

  // 「积压不动时照常超时」THEN 的前半句：积压减少过、之后不动，最迟在最后一次减少之后 4 倍心跳超时断开。
  // 后半句（从没减少过）在 flow-control.int.test.ts；这一支要先慢读一阵让积压减少，Windows 上一读积压就整个进了
  // 内核、归零，造不出"减少过、之后仍积着"，所以放在这里。
  test('积压不动时照常超时：使用端慢读一阵（积压减少过）后完全停止读取、也不发数据，最迟在最后一次减少之后 4 倍心跳超时断开', async () => {
    const { A, c1, framesAtPause, lastClientData, samples, stopSampling, goneAt } = await prepare();
    const T = heartbeat.timeoutMs;
    const stallLimitMs = STALLED_BACKLOG_TIMEOUT_FACTOR * T;
    // 管理端每 intervalMs 检查一次：减少被记下、超时被发现，各可能晚一个检查间隔
    const CHECK_LAG_MS = 2 * heartbeat.intervalMs;
    // 采样间隔：观察到的"最后一次减少"可能比实际晚这么多
    const SAMPLE_MS = 20;
    const decreasesSince = (from: number): Array<[number, number]> =>
      samples.filter((x, i) => i > 0 && x[0] > from && x[1] < samples[i - 1]![1]);

    // 慢读，观察到管理端的积压一减少就完全停止读取（最多等 20 秒）。不能多读：开发 VM 实测，读到约 5 秒时
    // 管理端剩下的积压会一下子整个进内核、归零，那就不是"积压还积着、不动"了
    const t0 = performance.now();
    const stop = readChunkByChunk(c1, 10, 16 * KiB);
    const readDeadline = t0 + 20_000;
    while (decreasesSince(t0).length < 1 && goneAt() === undefined && performance.now() < readDeadline) await sleep(5);
    stop(false);
    const frozenAt = performance.now();
    // 前提：慢读期间管理端这一侧的积压确实减少过，而且停读时连接还在、积压还有
    expect(decreasesSince(t0).length, '慢读期间管理端的积压没有减少').toBeGreaterThanOrEqual(1);
    expect(goneAt(), '停读之前连接就断了').toBeUndefined();
    expect(c1.frames.length).toBeGreaterThan(framesAtPause);

    // 从这里起 c1 不读也不发
    // （client_gone 由 prepare 里的等待取走并记下时间，这里等那个时间）
    await waitUntil(() => goneAt() !== undefined, stallLimitMs + CHECK_LAG_MS + 10_000, 'client_gone');
    const gone = goneAt()!;
    stopSampling();

    // 最后一次减少：停读之后内核可能还会再收一点，所以按采样到断开为止算
    const decs = decreasesSince(t0).filter(([t]) => t < gone);
    const lastDecrease = decs[decs.length - 1]![0];
    // 前提：最后一次减少之后积压一直不为 0（确实积着、不动）
    const after = samples.filter(([t]) => t >= lastDecrease);
    expect(after.length).toBeGreaterThan(10);
    expect(after.every(([, b]) => b > 0)).toBe(true);
    const shown = `停读 ${Math.round(frozenAt - t0)} ms，最后一次减少在停读后 ${Math.round(lastDecrease - frozenAt)} ms，` +
      `断开在最后一次减少后 ${Math.round(gone - lastDecrease)} ms`;

    // 断开发生在最后一次减少之后，不早于心跳超时（c1 最后发数据之后）
    expect(gone, shown).toBeGreaterThan(lastDecrease);
    expect(gone - lastClientData, shown).toBeGreaterThanOrEqual(T - TIMER_SLACK_MS);
    // 不是按普通心跳超时提前断的：不早于最后一次减少 + 心跳超时
    expect(gone - lastDecrease, shown).toBeGreaterThanOrEqual(T - SAMPLE_MS - TIMER_SLACK_MS);
    // 规格要求最近 4 倍心跳超时以内减少过就不断开，所以也不早于最后一次减少 + 4 倍心跳超时。
    // 停读之后积压只会不变或因 ping 略增，管理端在最后一次减少之后的第一次检查就会记下它，所以这里的时序是确定的
    expect(gone - lastDecrease, shown).toBeGreaterThanOrEqual(stallLimitMs - SAMPLE_MS - TIMER_SLACK_MS);
    // 最迟在最后一次减少之后 4 倍心跳超时（加两个检查间隔）断开
    expect(gone - lastDecrease, shown).toBeLessThanOrEqual(stallLimitMs + CHECK_LAG_MS + TIMER_SLACK_MS);

    // c1 恢复读取后看到连接已断开
    underlyingSocket(c1).resume();
    await within(c1.closed, 10_000, 'client closed after resume');
    expect(A.isOpen).toBe(true);
  }, 90_000);
});
