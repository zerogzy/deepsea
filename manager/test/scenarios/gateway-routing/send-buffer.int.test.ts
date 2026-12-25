// 场景测试：gateway-routing / 对端不读数据时断开
// 依据：specs/gateway-routing/spec.md；design.md 决策 11「发送积压上限」（发帧前检查 bufferedAmount + 这一帧，
// 超过 2 × MAX_FRAME_BYTES 就不发这一帧、terminate() 连接；日志 send_buffer_full：path，使用端连接加 cid，
// 中转端连接加 agentId；中转端连接因此断开时按中转端掉线处理）。日志事件见 manager/src/log.ts。
// 中转端不读数据：P1b design.md 决策 8 第 2 条（中转端拥塞时暂停读取使用端，积压到不了上限）、第 4 条（心跳），
// 靠心跳超时断开。
//
// 怎样让对端"不读数据"：暂停测试连接底层的 TLS socket（ws 的 _socket）。暂停之后 ws 收不到任何数据，
// 内核接收缓冲填满后 TCP 背压挡住管理端，管理端要发的数据就积在它自己的进程里。测试里断言前提：
// 暂停期间对端一帧也没收到，而管理端已经收到、要转给这条连接的数据确实超过了上限。
//
// 接收限速在测试里调大（不是这里要测的），让数据能很快流过管理端。
import type { Socket } from 'node:net';
import { MAX_FRAME_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { CLOSE_CODES } from '../../../src/gateway.ts';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, execResult, isRequest, isResponse, isStatus, sendRpc, sleep, within } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const MiB = 1024 * 1024;
const SEND_BUFFER_LIMIT = 2 * MAX_FRAME_BYTES; // 32 MiB
// 最多送这么多数据给不读的那一端；超过还没断开就判失败。留出的余量吸收内核缓冲和 TLS 缓冲。
const MAX_PUSH_BYTES = SEND_BUFFER_LIMIT + 64 * MiB;

const BIG_LIMITS = { bytesPerSec: 1024 * MiB, bytesBurst: 1024 * MiB, framesPerSec: 10_000, framesBurst: 10_000 };

/** 底层 socket（ws 的私有字段 _socket）。 */
function rawSocket(conn: TestConnection): Socket {
  const s = (conn.ws as unknown as { _socket?: Socket })._socket;
  if (s === undefined || s === null) throw new Error('test connection has no underlying socket');
  return s;
}

const hasLog = (g: TestGateway, event: string, pred: (e: Record<string, unknown>) => boolean = () => true): boolean =>
  g.logs().some((e) => e.event === event && pred(e));

describe('gateway-routing / 对端不读数据时断开 / 使用端连上后不读数据', () => {
  test('使用端停止读取、继续发请求：积压超过上限后这条连接被断开；另一个使用端照常得到响应', async () => {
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

    // 模拟中转端：给 c1 的 big-* 请求回 1 MiB 的 stdout，其余回小结果。记下回给 c1 的字节数和 c1 的 cid。
    const filler = 'Q'.repeat(MiB);
    let c1Cid: string | undefined;
    let bytesForC1 = 0;
    A.ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let f: ReceivedFrame;
      try {
        f = JSON.parse(Buffer.from(data as Buffer).toString('utf8'));
      } catch {
        return;
      }
      if (!isRequest(f)) return;
      const command = String(f.params?.command ?? '');
      if (command.startsWith('big-')) {
        c1Cid = f.cid as string;
        const text = JSON.stringify({ ch: 'rpc', id: f.id, result: execResult(filler) });
        bytesForC1 += Buffer.byteLength(text);
        A.sendRaw(text);
      } else {
        A.send({ ch: 'rpc', id: f.id, result: execResult('small') });
      }
    });

    // 对照：暂停前 c1 正常收发
    sendRpc(c1, 'warm', 'exec', { command: 'warm' });
    expect((await c1.next(isResponse('warm'))).result.stdout).toBe('small');

    const sock = rawSocket(c1);
    sock.pause();
    const framesAtPause = c1.frames.length;

    // c1 不读，继续发请求，直到管理端断开它（或送出的数据超过 MAX_PUSH_BYTES）
    let sent = 0;
    let bytesAtLog: number | undefined;
    let checkedOtherMidway = false;
    while (bytesForC1 < MAX_PUSH_BYTES) {
      if (hasLog(gw, 'send_buffer_full', (e) => e.path === '/client')) {
        bytesAtLog = bytesForC1;
        break;
      }
      sent++;
      sendRpc(c1, `big-${sent}`, 'exec', { command: `big-${sent}` });
      // 积压到一半时，另一个使用端的请求照常得到响应
      if (!checkedOtherMidway && bytesForC1 >= SEND_BUFFER_LIMIT / 2) {
        checkedOtherMidway = true;
        sendRpc(c2, 'mid', 'exec', { command: 'mid' });
        expect((await c2.next(isResponse('mid'))).result.stdout).toBe('small');
      }
      await sleep(15);
    }
    if (bytesAtLog === undefined) {
      // 再给管理端一点时间处理最后几帧
      await gw.waitForLog('send_buffer_full', (e) => e.path === '/client', 2000).catch(() => undefined);
      if (hasLog(gw, 'send_buffer_full', (e) => e.path === '/client')) bytesAtLog = bytesForC1;
    }
    // 前提：暂停期间 c1 一帧也没收到（数据确实积在了管理端这一侧）
    expect(checkedOtherMidway).toBe(true);
    expect(c1.frames.length).toBe(framesAtPause);
    expect(bytesAtLog, `管理端在收到 ${bytesForC1} 字节要转给 c1 的数据后仍没有断开它`).toBeDefined();
    // 前提：断开时要转给 c1 的数据确实超过了上限
    expect(bytesAtLog!).toBeGreaterThan(SEND_BUFFER_LIMIT);

    // 日志：连接 ID、接入路径；不含帧内容
    const entry = await gw.waitForLog('send_buffer_full', (e) => e.path === '/client');
    expect(entry.cid).toBe(c1Cid);
    expect(gw.logLines.join('\n')).not.toContain('QQQQQQQQ');

    // 恢复读取：读完内核里已有的数据后看到连接已被断开（terminate，没有关闭帧）
    sock.resume();
    const info = await within(c1.closed, 10_000, 'c1 closed after resume');
    expect(info.code).toBe(1006);
    // 断开之后没有发的帧不会再到：c1 收到的 big-* 响应少于发出的请求
    const bigResponses = c1.frames.filter((f) => isResponse()(f) && String(f.id).startsWith('big-')).length;
    expect(bigResponses).toBeLessThan(sent);

    // 断开之后另一个使用端照常
    sendRpc(c2, 'after', 'exec', { command: 'after' });
    expect((await c2.next(isResponse('after'))).result.stdout).toBe('small');
    expect(c2.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
  }, 60_000);
});

describe('gateway-routing / 对端不读数据时断开 / 中转端不读数据', () => {
  // 中转端拥塞后管理端暂停读取绑定它的使用端（P1b design.md 决策 8 第 2 条），积压到不了上限，
  // 所以中转端完全不读、也不回心跳时，靠心跳超时断开。心跳调短，让测试几秒内跑完。
  const heartbeat = { intervalMs: 250, timeoutMs: 1500 };
  const TIMER_SLACK_MS = 30;

  test('中转端停止读取、不回心跳，使用端继续发请求：心跳超时后中转端连接被断开，进行中的请求回 AGENT_OFFLINE', async () => {
    gw = await startTestGateway({
      agents: ['agent-a', 'agent-b'],
      limits: { client: BIG_LIMITS, agent: BIG_LIMITS },
      heartbeat,
    });
    const A = await gw.connectAgent('agent-a', { autoPong: false });
    const B = await gw.connectAgent('agent-b');
    autoReply(B);
    const a = await gw.connectClient('client-agent-a');
    const b = await gw.connectClient('client-agent-b');

    // 对照：暂停前 A 正常收请求。A 回的这条响应是它最后一次给管理端发数据
    sendRpc(a, 'warm', 'exec', { command: 'warm' });
    const warm = await A.next(isRequest);
    A.send({ ch: 'rpc', id: warm.id, result: execResult('ok') });
    const lastAgentData = performance.now();
    expect((await a.next(isResponse('warm'))).result.stdout).toBe('ok');

    const sock = rawSocket(A);
    sock.pause();
    const framesAtPause = A.frames.length;

    // 使用端连续发 24 个 stdin 为 2 MiB 的 exec，合计 48 MiB
    const stdin = 'S'.repeat(2 * MiB);
    const ids: string[] = [];
    let bytesSent = 0;
    for (let i = 1; i <= 24; i++) {
      const id = `in-${i}`;
      ids.push(id);
      const text = JSON.stringify({ ch: 'rpc', id, method: 'exec', params: { command: id, stdin } });
      bytesSent += Buffer.byteLength(text);
      a.sendRaw(text);
    }
    // 前提：要是管理端把这些请求全转给中转端，积压会超过发送积压上限（那样断开的原因就成了积压，不是心跳）
    expect(bytesSent).toBeGreaterThan(SEND_BUFFER_LIMIT + 8 * MiB);
    // 前提：中转端连接确实拥塞了，管理端因此暂停读取使用端
    await gw.waitForLog('agent_congested', (e) => e.agentId === 'agent-a', 10_000);

    // 心跳超时后中转端连接被断开，按中转端离线处理
    await gw.waitForLog('agent_offline', (e) => e.agentId === 'agent-a', heartbeat.timeoutMs + heartbeat.intervalMs + 5000);
    const offlineAt = performance.now();
    expect(offlineAt - lastAgentData).toBeGreaterThanOrEqual(heartbeat.timeoutMs - TIMER_SLACK_MS);
    // 前提：暂停期间 A 一帧也没收到
    expect(A.frames.length).toBe(framesAtPause);
    // 断开的原因是心跳超时，不是积压超限
    expect(hasLog(gw, 'send_buffer_full', (e) => e.path === '/agent')).toBe(false);
    expect(gw.logLines.join('\n')).not.toContain('SSSSSSSS');

    // 进行中的请求都以 AGENT_OFFLINE 结束，使用端收到 online=false，使用端连接保持
    for (const id of ids) {
      const res = await a.next(isResponse(id), 20_000);
      expect(res.error?.code, `request ${id}`).toBe('AGENT_OFFLINE');
    }
    await a.next(isStatus(false), 10_000);
    expect(a.isOpen).toBe(true);

    // 中转端恢复读取后看到连接已被断开
    sock.resume();
    const info = await within(A.closed, 10_000, 'agent closed after resume');
    expect([CLOSE_CODES.heartbeatTimeout, 1006]).toContain(info.code);

    // 其他连接照常：另一台中转端和它的使用端不受影响
    sendRpc(b, 'b1', 'exec', { command: 'b1' });
    expect((await b.next(isResponse('b1'))).result).toBeDefined();
    expect(B.isOpen).toBe(true);
  }, 60_000);
});
