// 场景测试：gateway-routing 的网关流控
//   「中转端连接积压时暂停读取使用端」「使用端连接积压时通知中转端」「发送积压在减少的连接不按心跳判超时」（其中
//   「慢链路上的大量数据」只在 Linux 上能测，见 slow-link.linux.test.ts）
// 依据：specs/gateway-routing/spec.md；P1b design.md 决策 8 第 2、3、4 条（水位：AGENT_CONGESTED_BYTES 4 MiB /
// AGENT_UNCONGESTED_BYTES 1 MiB、CLIENT_FLOW_PAUSE_BYTES 8 MiB / CLIENT_FLOW_RESUME_BYTES 6 MiB，拥塞或暂停期间
// 每 FLOW_POLL_MS 查一次；心跳检查时积压比上次少算作有回应）、决策 15（慢的对端）。
// 日志事件见 manager/src/log.ts（agent_congested / agent_uncongested：agentId；client_flow：cid、paused）。
//
// 怎样让对端"不读"或"读得慢"：暂停测试连接底层的 TLS socket。管理端和测试在同一个进程里，看不到管理端的
// bufferedAmount，所以断言前先用能观察到的量确认前提：对端一帧也没读到、推出去的字节数超过阈值、
// 管理端已经处理完推来的数据（用另一条连接的探测请求确认，同一条中转端连接上管理端按顺序处理）。
//
// 发数据要分开发，不能同一时刻连发：Windows 上只要内核发送缓冲还有空，一次 send 不论多大都整个收进内核，
// 同一时刻连发的一大批会被 writev 合成一次 send，几十 MiB 都进了内核，发送方的 bufferedAmount 立刻归零，
// 看起来就像对端在读（实测：TLS 连接、对端暂停，同步连写 16 MiB，200 ms 后 writableLength 为 0、对端只读到
// 48 KiB；每 10 ms 写 512 KiB 时 writableLength 停在 15 MiB）。所以测试里每帧之间等 10 ms，
// 让每一帧都是单独的一次 send。
//
// 即使分开发，对端暂停后内核（双方的发送、接收缓冲）也还能收下几 MiB，这部分管理端的 bufferedAmount 看不到：
// Windows 回环上实测，订阅过、收发过数据的使用端连接暂停后，推 6 MiB 全被内核收下，管理端的 writableLength
// 一直是 0。所以要管理端"看得到"使用端连接积压的场景，都推到管理端自己报出积压为止（中转端收到
// client_flow paused:true，即管理端这一侧的积压达到了 8 MiB）。
//
// 接收限速在测试里调大（不是这里要测的），让数据能很快流过管理端。
import {
  STREAM_CREDIT_BATCH_BYTES,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  MAX_STREAMS_PER_CONNECTION,
  streamEndFrame,
} from '@deepsea/protocol';
import { Server as TlsServer } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { AGENT_CONGESTED_BYTES, CLIENT_FLOW_PAUSE_BYTES, CLOSE_CODES, FLOW_POLL_MS, STALLED_BACKLOG_TIMEOUT_FACTOR } from '../../../src/gateway.ts';
import { startTestGateway, underlyingSocket } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, isEvent, isRequest, isResponse, sendRpc, sleep, subscribe, within } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const MiB = 1024 * 1024;
const KiB = 1024;
const BIG_LIMITS = { bytesPerSec: 1024 * MiB, bytesBurst: 1024 * MiB, framesPerSec: 10_000, framesBurst: 10_000 };
// 计时断言的容差：只吸收计时器和时钟取整的误差
const TIMER_SLACK_MS = 30;
// 最多向不读的使用端推这么多；必须低于发送积压上限（32 MiB），免得连接因积压超限被断开
const MAX_PUSH_BYTES = 24 * MiB;

const hasLog = (g: TestGateway, event: string, pred: (e: Record<string, unknown>) => boolean = () => true): boolean =>
  g.logs().some((e) => e.event === event && pred(e));

/** 中转端收到的 client_flow。给了 cid、paused 时只认对应的。 */
const isClientFlow =
  (cid?: string, paused?: boolean) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' &&
    f !== null &&
    !Buffer.isBuffer(f) &&
    f.ch === 'ctl' &&
    f.type === 'client_flow' &&
    (cid === undefined || f.cid === cid) &&
    (paused === undefined || f.paused === paused);

/** 中转端收到的 client_gone。 */
const isClientGone = (cid: string) => (f: ReceivedFrame): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'client_gone' && f.cid === cid;

/** 一条会话事件的文本，msg 里带 padBytes 字节的填充。 */
function eventText(cid: string, sid: string, seq: number, padBytes: number): string {
  return JSON.stringify({ ch: 'session', sid, seq, msg: { type: 'assistant', pad: 'p'.repeat(padBytes) }, cid });
}

/** 轮询到条件成立，超时报错。 */
async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await sleep(10);
  }
}
describe('gateway-routing / 中转端连接积压时暂停读取使用端 / 中转端读得慢', () => {
  test('中转端暂停读取，两个使用端合计发 48 MiB 请求：管理端停止读取使用端；中转端恢复后请求按各自顺序到达，三条连接都没断开', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      limits: { client: BIG_LIMITS, agent: BIG_LIMITS },
    });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');

    // 对照：暂停前两个使用端都能正常收发；顺便记下各自的 cid
    const cids: Record<string, string> = {};
    for (const [name, c] of [['c1', c1], ['c2', c2]] as const) {
      sendRpc(c, `warm-${name}`, 'exec', { command: `warm-${name}` });
      const req = await A.next(isRequest);
      cids[name] = req.cid as string;
      A.send({ ch: 'rpc', id: req.id, result: { exitCode: 0, signal: null, stdout: 'ok', stderr: '', timedOut: false, truncated: false } });
      expect((await c.next(isResponse(`warm-${name}`))).result.stdout).toBe('ok');
    }

    const sock = underlyingSocket(A);
    sock.pause();
    const framesAtPause = A.frames.length;

    // 两个使用端交替各发 12 个 stdin 为 2 MiB 的 exec，合计 48 MiB
    const PER_CLIENT = 12;
    const stdin = 'S'.repeat(2 * MiB);
    let bytesSent = 0;
    for (let i = 1; i <= PER_CLIENT; i++) {
      for (const [name, c] of [['c1', c1], ['c2', c2]] as const) {
        const text = JSON.stringify({ ch: 'rpc', id: `${name}-${i}`, method: 'exec', params: { command: `${name}-${i}`, stdin } });
        bytesSent += Buffer.byteLength(text);
        c.sendRaw(text);
        await sleep(10);
      }
    }
    expect(bytesSent).toBeGreaterThanOrEqual(48 * MiB);

    // 前提一：管理端到中转端的积压达到了拥塞水位
    const congested = await gw.waitForLog('agent_congested', (e) => e.agentId === 'agent-a', 10_000);
    expect(congested.agentId).toBe('agent-a');
    expect(A.frames.length).toBe(framesAtPause);

    // 前提二：管理端读使用端的数据确实停下了——两个使用端那一侧待发的数据不再减少，而且大部分都没被读走
    await sleep(300);
    const pending1 = c1.ws.bufferedAmount + c2.ws.bufferedAmount;
    await sleep(500);
    const pending2 = c1.ws.bufferedAmount + c2.ws.bufferedAmount;
    expect(pending2, '暂停期间使用端那一侧待发的数据仍在减少：管理端还在读').toBe(pending1);
    expect(pending1).toBeGreaterThan(16 * MiB);
    // 期间没有因积压超限断开任何连接
    expect(hasLog(gw, 'send_buffer_full')).toBe(false);

    // 中转端恢复读取
    sock.resume();
    const requestsAt = (): ReceivedFrame[] => A.frames.filter((f) => isRequest(f) && /^c[12]-\d+$/.test(String(f.params?.command)));
    await waitUntil(() => requestsAt().length >= 2 * PER_CLIENT, 30_000, 'all requests reached agent');

    // 两个使用端的请求都按各自发出的顺序到达中转端
    const reqs = requestsAt();
    for (const name of ['c1', 'c2'] as const) {
      const got = reqs.filter((f) => f.cid === cids[name]).map((f) => f.params.command);
      expect(got, name).toEqual(Array.from({ length: PER_CLIENT }, (_, i) => `${name}-${i + 1}`));
    }
    // stdin 完整转发
    expect(reqs.every((f) => f.params.stdin.length === 2 * MiB)).toBe(true);

    // 拥塞解除
    await gw.waitForLog('agent_uncongested', (e) => e.agentId === 'agent-a', 10_000);

    // 三条连接都没有断开
    expect(A.isOpen).toBe(true);
    expect(c1.isOpen).toBe(true);
    expect(c2.isOpen).toBe(true);
    expect(hasLog(gw, 'send_buffer_full')).toBe(false);
    expect(hasLog(gw, 'agent_offline')).toBe(false);
    expect(gw.logLines.join('\n')).not.toContain('SSSSSSSS');
  }, 90_000);

  test('拥塞解除：中转端恢复读取、积压降下来后有 agent_uncongested，之后的请求照常转发', async () => {
    gw = await startTestGateway({ limits: { client: BIG_LIMITS, agent: BIG_LIMITS } });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('client-agent-a');

    const sock = underlyingSocket(A);
    sock.pause();

    // 8 个 2 MiB 的请求，合计 16 MiB：远超拥塞水位，扣掉内核能收下的几 MiB 之后仍超过（见文件头）
    const N = 8;
    const stdin = 'S'.repeat(2 * MiB);
    let bytesSent = 0;
    for (let i = 1; i <= N; i++) {
      const text = JSON.stringify({ ch: 'rpc', id: `r${i}`, method: 'exec', params: { command: `r${i}`, stdin } });
      bytesSent += Buffer.byteLength(text);
      c1.sendRaw(text);
      await sleep(10);
    }
    expect(bytesSent).toBeGreaterThan(4 * AGENT_CONGESTED_BYTES);

    await gw.waitForLog('agent_congested', (e) => e.agentId === 'agent-a', 10_000);
    // 中转端还没读时，拥塞状态最终停在"拥塞"，不再变化。
    // 负载下管理端可能在同一时刻转出好几帧，Windows 内核会把这次 send 整个收下，管理端量到的积压真的短暂掉到
    // 1 MiB 以下，于是会先有一次解除、再拥塞（文件头"发数据要分开发"一段）。规格按管理端量到的积压判断，
    // 这样的来回是允许的；要求的是内核收满之后，中转端不读就一直拥塞。
    const flowLogs = (): string[] =>
      gw!.logs().filter((e) => e.event === 'agent_congested' || e.event === 'agent_uncongested').map((e) => e.event as string);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const before = flowLogs().length;
      await sleep(20 * FLOW_POLL_MS);
      const now = flowLogs();
      if (now.length === before && now[now.length - 1] === 'agent_congested') break;
      if (Date.now() > deadline) throw new Error(`congestion did not settle while agent is not reading: ${now.join(',')}`);
    }
    const settled = flowLogs().length;
    expect(A.frames.filter(isRequest)).toEqual([]);

    sock.resume();
    // 中转端读走之后解除
    await waitUntil(() => flowLogs().length > settled, 10_000, 'agent_uncongested after resume');
    expect(flowLogs()[settled]).toBe('agent_uncongested');
    const un = gw.logs().filter((e) => e.event === 'agent_uncongested').pop()!;
    expect(un.agentId).toBe('agent-a');

    // 请求按顺序全部到达；解除之后新请求照常转发、得到响应
    await waitUntil(() => A.frames.filter(isRequest).length >= N, 10_000, 'requests reached agent');
    expect(A.frames.filter(isRequest).map((f) => f.params.command)).toEqual(Array.from({ length: N }, (_, i) => `r${i + 1}`));
    sendRpc(c1, 'after', 'session.list', {});
    const req = await A.next((f) => isRequest(f) && f.method === 'session.list', 5000);
    A.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await c1.next(isResponse('after'), 5000)).result).toEqual({ sessions: [] });
    expect(A.isOpen).toBe(true);
    expect(c1.isOpen).toBe(true);
  }, 60_000);
});

describe('gateway-routing / 使用端连接积压时通知中转端 / 使用端读得慢', () => {
  /**
   * 使用端已暂停读取：中转端每次推 512 KiB 的会话事件，直到收到这条连接的 client_flow 或推满 MAX_PUSH_BYTES。
   * 返回推出去的条数和收到通知时已推的字节数（没收到时 undefined）。
   */
  async function pushUntilFlow(A: TestConnection, cid: string, sid: string): Promise<{ seq: number; pushed: number; pushedAtFlow: number | undefined }> {
    let seq = 0;
    let pushed = 0;
    while (pushed < MAX_PUSH_BYTES) {
      if (A.frames.some(isClientFlow(cid))) return { seq, pushed, pushedAtFlow: pushed };
      seq++;
      const text = eventText(cid, sid, seq, 512 * KiB);
      pushed += Buffer.byteLength(text);
      A.sendRaw(text);
      await sleep(10);
    }
    await A.next(isClientFlow(cid), 2000).catch(() => undefined);
    return { seq, pushed, pushedAtFlow: A.frames.some(isClientFlow(cid)) ? pushed : undefined };
  }

  test('使用端停止读取、中转端持续推送：积压达到 8 MiB 后中转端收到一次 paused:true，恢复读取后收到一次 paused:false', async () => {
    gw = await startTestGateway({ limits: { client: BIG_LIMITS, agent: BIG_LIMITS } });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('client-agent-a');
    const cid = await subscribe(c1, A, 's1');

    const sock = underlyingSocket(c1);
    sock.pause();
    const framesAtPause = c1.frames.length;

    const pushedUntil = await pushUntilFlow(A, cid, 's1');
    const { pushedAtFlow } = pushedUntil;
    let seq = pushedUntil.seq;
    expect(pushedAtFlow, `推了 ${MAX_PUSH_BYTES} 字节仍没收到 client_flow`).toBeDefined();
    // 前提：积压不会超过推出去的字节数，所以通知只能在推够 8 MiB 之后出现
    expect(pushedAtFlow!).toBeGreaterThanOrEqual(CLIENT_FLOW_PAUSE_BYTES);
    // 前提：使用端一帧也没读到
    expect(c1.frames.length).toBe(framesAtPause);

    const flows = (): ReceivedFrame[] => A.frames.filter(isClientFlow());
    expect(flows()).toHaveLength(1);
    expect(flows()[0]).toEqual({ ch: 'ctl', type: 'client_flow', cid, paused: true });

    // 已经暂停时再推 2 MiB：同一状态不重复发；使用端没读，也不会发 paused:false
    for (let i = 0; i < 4; i++) {
      seq++;
      A.sendRaw(eventText(cid, 's1', seq, 512 * KiB));
    }
    await sleep(20 * FLOW_POLL_MS);
    expect(flows()).toHaveLength(1);
    expect(c1.frames.length).toBe(framesAtPause);

    const logPaused = await gw.waitForLog('client_flow', (e) => e.paused === true);
    expect(logPaused.cid).toBe(cid);

    // 使用端恢复读取：积压降下来后收到一次 paused:false
    sock.resume();
    await A.next(isClientFlow(cid, false), 15_000);
    const got: number[] = [];
    for (let i = 0; i < seq; i++) got.push((await c1.next(isEvent('s1'), 15_000)).seq as number);
    expect(got).toEqual(Array.from({ length: seq }, (_, i) => i + 1));
    await sleep(20 * FLOW_POLL_MS);
    expect(flows()).toEqual([
      { ch: 'ctl', type: 'client_flow', cid, paused: true },
      { ch: 'ctl', type: 'client_flow', cid, paused: false },
    ]);
    const logResumed = await gw.waitForLog('client_flow', (e) => e.paused === false);
    expect(logResumed.cid).toBe(cid);
    expect(c1.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
  }, 60_000);

  test('连接断开后不再为它发 client_flow', async () => {
    gw = await startTestGateway({ limits: { client: BIG_LIMITS, agent: BIG_LIMITS } });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('client-agent-a');
    const cid = await subscribe(c1, A, 's1');

    underlyingSocket(c1).pause();
    const pushedUntil = await pushUntilFlow(A, cid, 's1');
    const { pushedAtFlow } = pushedUntil;
    let seq = pushedUntil.seq;
    // 前提：这条连接已经处在"暂停"状态
    expect(pushedAtFlow, `推了 ${MAX_PUSH_BYTES} 字节仍没收到 client_flow`).toBeDefined();
    expect(A.frames.filter(isClientFlow(cid))).toEqual([{ ch: 'ctl', type: 'client_flow', cid, paused: true }]);

    // 使用端断线：管理端通知中转端 client_gone
    c1.terminate();
    await A.next(isClientGone(cid), 10_000);
    const mark = A.frames.length;

    // 中转端还不知道、继续推几条；断开之后积压没了，也不再为这条连接发 client_flow
    for (let i = 0; i < 4; i++) {
      seq++;
      A.sendRaw(eventText(cid, 's1', seq, 512 * KiB));
    }
    await sleep(20 * FLOW_POLL_MS);
    expect(A.frames.slice(mark).filter(isClientFlow(cid))).toEqual([]);
    expect(A.isOpen).toBe(true);
  }, 60_000);
});

describe('gateway-routing / 使用端连接积压时通知中转端 / 积压没到 8 MiB 不通知', () => {
  test('8 个下载同时满速进行、使用端照常读取：中转端收不到 client_flow', async () => {
    gw = await startTestGateway({ limits: { client: BIG_LIMITS, agent: BIG_LIMITS } });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('client-agent-a');

    const STREAMS = MAX_STREAMS_PER_CONNECTION;
    const PER_STREAM = 4 * MiB;
    // 前提：全部流的额度之和低于通知水位（规格："8 个流 × 512 KiB"）
    expect(STREAMS).toBe(8);
    expect(STREAMS * STREAM_WINDOW_BYTES).toBeLessThan(CLIENT_FLOW_PAUSE_BYTES);

    // 打开 8 个下载
    let cid = '';
    for (let id = 1; id <= STREAMS; id++) {
      sendRpc(c1, `dl-${id}`, 'fs.download', { streamId: id, path: `/tmp/deepsea-test-dl-${id}` });
      const req = await A.next((f) => isRequest(f) && f.method === 'fs.download' && f.params?.streamId === id);
      cid = req.cid as string;
      A.send({ ch: 'rpc', id: req.id, result: { size: PER_STREAM, mtimeMs: 0 } });
      expect((await c1.next(isResponse(`dl-${id}`))).error).toBeUndefined();
    }

    // 模拟中转端：每个流按额度发 DATA（每帧至多 STREAM_MAX_DATA_BYTES），额度用完就等使用端的 CREDIT，发完发 END
    const credit = new Map<number, number>();
    const remaining = new Map<number, number>();
    const ended = new Set<number>();
    let sentBeforeAnyCredit = 0;
    let creditsSeen = 0;
    const pump = (id: number): void => {
      while (remaining.get(id)! > 0 && credit.get(id)! > 0) {
        const n = Math.min(STREAM_MAX_DATA_BYTES, remaining.get(id)!, credit.get(id)!);
        A.sendStream({ op: 'data', streamId: id, data: new Uint8Array(n).fill(id), cid });
        credit.set(id, credit.get(id)! - n);
        remaining.set(id, remaining.get(id)! - n);
        if (creditsSeen === 0) sentBeforeAnyCredit += n;
      }
      if (remaining.get(id) === 0 && !ended.has(id)) {
        ended.add(id);
        A.sendStream({ ...streamEndFrame(id), cid });
      }
    };
    A.ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const f = A.decodeStream(Buffer.from(data as Buffer));
      if (f?.op !== 'credit') return;
      creditsSeen++;
      credit.set(f.streamId, credit.get(f.streamId)! + f.credit);
      pump(f.streamId);
    });

    // 使用端照常读：收够 STREAM_CREDIT_BATCH_BYTES 就补一次额度
    const received = new Map<number, number>();
    const unacked = new Map<number, number>();
    const done = new Set<number>();
    let wrongBytes = 0;
    c1.ws.on('message', (data, isBinary) => {
      if (!isBinary) return;
      const f = c1.decodeStream(Buffer.from(data as Buffer));
      if (f === undefined) return;
      if (f.op === 'data') {
        if (f.data[0] !== f.streamId || f.data[f.data.length - 1] !== f.streamId) wrongBytes++;
        received.set(f.streamId, (received.get(f.streamId) ?? 0) + f.data.byteLength);
        const u = (unacked.get(f.streamId) ?? 0) + f.data.byteLength;
        if (u >= STREAM_CREDIT_BATCH_BYTES) {
          c1.sendStream({ op: 'credit', streamId: f.streamId, credit: u });
          unacked.set(f.streamId, 0);
        } else unacked.set(f.streamId, u);
      } else if (f.op === 'end') done.add(f.streamId);
    });

    for (let id = 1; id <= STREAMS; id++) {
      credit.set(id, STREAM_WINDOW_BYTES);
      remaining.set(id, PER_STREAM);
    }
    for (let id = 1; id <= STREAMS; id++) pump(id);
    // 前提：8 个流一开始就同时把额度用满（合计 4 MiB）
    expect(sentBeforeAnyCredit).toBe(STREAMS * STREAM_WINDOW_BYTES);

    await waitUntil(() => done.size === STREAMS, 60_000, 'all downloads ended');
    for (let id = 1; id <= STREAMS; id++) expect(received.get(id), `stream ${id}`).toBe(PER_STREAM);
    expect(wrongBytes).toBe(0);
    expect(creditsSeen).toBeGreaterThan(0);

    // 全程中转端收不到 client_flow
    await sleep(20 * FLOW_POLL_MS);
    expect(A.frames.filter(isClientFlow())).toEqual([]);
    expect(hasLog(gw, 'client_flow')).toBe(false);
    expect(c1.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
  }, 90_000);
});

describe('gateway-routing / 发送积压在减少的连接不按心跳判超时 / 积压不动时照常超时', () => {
  const heartbeat = { intervalMs: 250, timeoutMs: 1500 };
  const PAD = 256 * KiB;
  // 管理端每 intervalMs 检查一次：减少被记下、超时被发现，各可能晚一个检查间隔
  const CHECK_LAG_MS = 2 * heartbeat.intervalMs;

  // 观察管理端这一侧的发送积压：截住管理端 TLS 服务器接受的连接，按对端端口找到发给 c1 的那条，
  // 定时读它的 writableLength（ws 的 bufferedAmount 就是它，本测试不用压缩）。只读，不改任何东西。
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

  interface BacklogSamples {
    /** [距采样开始的毫秒数换算成 performance.now()，积压字节数]，只收连接还没销毁时的样本。 */
    readonly samples: Array<[number, number]>;
    stop(): void;
  }

  function sampleBacklog(c1: TestConnection): BacklogSamples {
    const port = underlyingSocket(c1).localPort;
    const sock = serverSockets.find((s) => s.remotePort === port);
    if (sock === undefined) throw new Error('server-side socket of c1 not found');
    const samples: Array<[number, number]> = [];
    const timer = setInterval(() => {
      if (!sock.destroyed) samples.push([performance.now(), sock.writableLength]);
    }, 20);
    return { samples, stop: () => clearInterval(timer) };
  }

  /**
   * 准备：c1 订阅 s1 后暂停读取，中转端每 10 ms 推一条 256 KiB 的事件，直到收到这条连接的 client_flow paused:true
   * （管理端这一侧对 c1 的积压达到了 8 MiB，见文件头）；然后 c2 发探测请求，等到它的响应说明管理端已经处理完
   * 推来的全部事件（同一条中转端连接上管理端按顺序处理）。准备期间 c1 每 100 ms 发一个小请求，免得准备阶段就被
   * 心跳超时断开；准备完停止。返回 c1 最后一次发数据的时间和积压的采样。
   */
  async function prepare(): Promise<{ A: TestConnection; c1: TestConnection; cid: string; framesAtPause: number; lastClientData: number; backlog: BacklogSamples }> {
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
    let lastClientData = performance.now();
    autoReply(A);
    const backlog = sampleBacklog(c1);

    underlyingSocket(c1).pause();
    const framesAtPause = c1.frames.length;
    let n = 0;
    const keepalive = (): void => {
      n++;
      sendRpc(c1, `ka-${n}`, 'session.list', {});
      lastClientData = performance.now();
    };
    const timer = setInterval(keepalive, 100);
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
      clearInterval(timer);
    }
    keepalive();
    // 前提：管理端这一侧对 c1 的积压达到过 8 MiB（管理端自己报的），而 c1 一帧也没读到
    expect(A.frames.some(isClientFlow(cid, true)), `推了 ${pushed} 字节，管理端仍没报出对 c1 的积压`).toBe(true);
    expect(pushed).toBeGreaterThanOrEqual(CLIENT_FLOW_PAUSE_BYTES);
    expect(c1.frames.length).toBe(framesAtPause);
    return { A, c1, cid, framesAtPause, lastClientData, backlog };
  }

  test('积压不动时照常超时：使用端完全停止读取、也不发数据，管理端按规格的时间断开它', async () => {
    const { A, c1, cid, framesAtPause, lastClientData, backlog } = await prepare();

    // 从这里起 c1 不读也不发
    // 等待上限按规格里最长的情况（4 倍心跳超时）给足
    await A.next(isClientGone(cid), heartbeat.timeoutMs + STALLED_BACKLOG_TIMEOUT_FACTOR * heartbeat.timeoutMs + CHECK_LAG_MS + 5000);
    const goneAt = performance.now();
    backlog.stop();
    // 前提：断开之前 c1 一帧也没读到
    expect(c1.frames.length).toBe(framesAtPause);

    // 用例里实际是哪种情况取决于内核：Windows 本机实测每次都是 c1 暂停之后积压只涨不减，属于规格 THEN 的
    // "从来没有积压减少过"——心跳超时后就断开；GitHub 的 Windows Server runner 上每次都在 c1 最后发数据之后
    // 1.2 到 1.4 秒出现一次积压减少（内核接收缓冲自动调大，多收了一些），属于"减少过之后不动"——
    // 最迟在最后一次减少之后 4 倍心跳超时断开。两种情况都按规格断言各自的时间，哪种都不是前提。
    const s = backlog.samples;
    expect(s.length).toBeGreaterThan(10);
    const decreases = s.filter((x, i) => i > 0 && x[1] < s[i - 1]![1]).map(([t]) => t);
    // 前提：积压确实积着——c1 最后发数据之后一直不为 0
    expect(s.filter(([t]) => t > lastClientData).every(([, b]) => b > 0)).toBe(true);

    // 任何情况下都不早于心跳超时
    expect(goneAt - lastClientData).toBeGreaterThanOrEqual(heartbeat.timeoutMs - TIMER_SLACK_MS);
    if (decreases.length === 0) {
      // 从来没有减少过：心跳超时后就断开，不晚于心跳超时加上检查间隔带来的延迟
      expect(goneAt - lastClientData).toBeLessThanOrEqual(heartbeat.timeoutMs + CHECK_LAG_MS + TIMER_SLACK_MS);
    } else {
      // 减少过：最迟在最后一次减少之后 4 倍心跳超时断开（采样和管理端的检查各可能差一个检查间隔）。
      // 这里的采样是 20 ms 一次，比管理端的检查细，管理端记下的最后一次减少不会比采样看到的晚多少。
      const lastDecrease = decreases[decreases.length - 1]!;
      // 规格：心跳超时到了、且最近 4 倍心跳超时内积压减少过才不断开，所以上界是两者中较晚的那个；
      // 减少发生在 c1 最后发数据之前（准备阶段）时，上界仍是心跳超时加检查间隔。
      const bound = Math.max(
        lastClientData + heartbeat.timeoutMs + CHECK_LAG_MS + TIMER_SLACK_MS,
        lastDecrease + STALLED_BACKLOG_TIMEOUT_FACTOR * heartbeat.timeoutMs + CHECK_LAG_MS + TIMER_SLACK_MS,
      );
      expect(goneAt).toBeLessThanOrEqual(bound);
    }

    // c1 恢复读取后看到连接已断开
    underlyingSocket(c1).resume();
    const info = await within(c1.closed, 10_000, 'client closed after resume');
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);
    expect(A.isOpen).toBe(true);
  }, 60_000);
});
