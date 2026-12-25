// 场景测试：stream-channel / 中转端发流数据时看自己的发送积压 / 积压高时暂停发流数据。
// 依据：specs/stream-channel/spec.md「中转端发流数据时看自己的发送积压」；design.md 决策 4（不低于 1 MiB 就每 5 ms 再看一次）、
// 决策 15（流管理用假的发送函数和假的积压测）。
//
// 直接用 agent/src/streams.ts 的 StreamManager，不经网关：send 记下发出的帧，backlog() 返回测试手动设置的值。
// 不依赖 WebSocket 的 bufferedAmount（Windows 内核一次收下整个 send，见 docs/lessons.md）。
import { describe, expect, test } from 'vitest';
import { STREAM_MAX_DATA_BYTES, STREAM_WINDOW_BYTES } from '@deepsea/protocol';
import type { AgentStreamFrame } from '@deepsea/protocol';
import { STREAM_BACKLOG_PAUSE_BYTES, STREAM_BACKLOG_POLL_MS, StreamManager } from '../../../src/streams.ts';
import type { StreamHandle } from '../../../src/streams.ts';

const CID = 'c1';
/** 等这么久足够 StreamManager 再看好几次积压。 */
const SETTLE_MS = STREAM_BACKLOG_POLL_MS * 20;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 确定的测试数据：第 i 字节是 i mod 251（251 是素数，块边界错位时内容会对不上）。 */
function pattern(n: number): Uint8Array {
  const u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = i % 251;
  return u;
}

interface Fake {
  mgr: StreamManager;
  stream: StreamHandle;
  sent: AgentStreamFrame[];
  /** 当前假的积压。 */
  backlog: number;
  /** 每发出一帧之后调用（可以在这里改积压）。 */
  afterSend?: (f: AgentStreamFrame) => void;
}

/** 建一个 StreamManager，登记并打开一个 'out' 方向的流 1。 */
function setupFake(initialBacklog: number): Fake {
  const fake = { sent: [] as AgentStreamFrame[], backlog: initialBacklog } as Fake;
  fake.mgr = new StreamManager({
    send: (f) => {
      // 帧里的数据可能是视图，拷贝一份
      const copy = (f.op === 'data' || f.op === 'data_stderr' ? { ...f, data: Uint8Array.from(f.data) } : f) as AgentStreamFrame;
      fake.sent.push(copy);
      fake.afterSend?.(copy);
      return true;
    },
    backlog: () => fake.backlog,
  });
  fake.stream = fake.mgr.register(CID, 1, 'out');
  fake.mgr.opened(CID, 1);
  return fake;
}

const dataFrames = (sent: AgentStreamFrame[], op: 'data' | 'data_stderr' = 'data') =>
  sent.filter((f): f is AgentStreamFrame & { op: 'data' | 'data_stderr'; data: Uint8Array } => f.op === op);

function concat(frames: Array<{ data: Uint8Array }>): Buffer {
  return Buffer.concat(frames.map((f) => Buffer.from(f.data)));
}

describe('stream-channel / 中转端发流数据时看自己的发送积压', () => {
  test('常量：暂停阈值 1 MiB，轮询间隔 5 ms', () => {
    expect(STREAM_BACKLOG_PAUSE_BYTES).toBe(1024 * 1024);
    expect(STREAM_BACKLOG_POLL_MS).toBe(5);
  });

  test('stream-channel / 中转端发流数据时看自己的发送积压 / 积压高时暂停发流数据：积压不低于 1 MiB 时不发 DATA；降到 1 MiB 以下后按顺序接着发，不缺不重', async () => {
    const data = pattern(200 * 1024);
    // 前提：数据不超过额度窗口，停下来只可能是因为积压
    expect(data.byteLength).toBeLessThan(STREAM_WINDOW_BYTES);

    const fake = setupFake(STREAM_BACKLOG_PAUSE_BYTES); // 正好 1 MiB 也算高（"不低于"）
    let settled = false;
    const p = fake.stream.write(data).then((v) => {
      settled = true;
      return v;
    });
    await sleep(SETTLE_MS);
    expect(dataFrames(fake.sent)).toHaveLength(0);
    expect(settled).toBe(false);

    fake.backlog = STREAM_BACKLOG_PAUSE_BYTES - 1;
    expect(await p).toBe(true);
    const frames = dataFrames(fake.sent);
    for (const f of frames) {
      expect(f.cid).toBe(CID);
      expect(f.streamId).toBe(1);
      expect(f.data.byteLength).toBeGreaterThan(0);
      expect(f.data.byteLength).toBeLessThanOrEqual(STREAM_MAX_DATA_BYTES);
    }
    expect(concat(frames).equals(Buffer.from(data))).toBe(true);
  });

  test('stream-channel / 中转端发流数据时看自己的发送积压 / 积压高时暂停发流数据（发送中途积压升高）：每帧之前都看积压，升高后停下，降下来后接着发，不缺不重', async () => {
    const data = pattern(3 * STREAM_MAX_DATA_BYTES + 1000);
    expect(data.byteLength).toBeLessThan(STREAM_WINDOW_BYTES);

    const fake = setupFake(0);
    // 发出第一个 DATA 之后积压升到阈值
    fake.afterSend = (f) => {
      if (f.op === 'data') fake.backlog = STREAM_BACKLOG_PAUSE_BYTES;
    };
    const p = fake.stream.write(data);
    await sleep(SETTLE_MS);
    // 前提：数据要分好几帧发（第一帧之后还有剩下的）
    expect(dataFrames(fake.sent)).toHaveLength(1);
    expect(dataFrames(fake.sent)[0]!.data.byteLength).toBeLessThan(data.byteLength);

    fake.afterSend = undefined;
    fake.backlog = 0;
    expect(await p).toBe(true);
    expect(concat(dataFrames(fake.sent)).equals(Buffer.from(data))).toBe(true);
  });

  test('stream-channel / 中转端发流数据时看自己的发送积压（补充）：DATA_STDERR 同样在积压高时暂停', async () => {
    const data = pattern(1000);
    const fake = setupFake(STREAM_BACKLOG_PAUSE_BYTES + 1);
    const p = fake.stream.write(data, { stderr: true });
    await sleep(SETTLE_MS);
    expect(fake.sent).toHaveLength(0);

    fake.backlog = 0;
    expect(await p).toBe(true);
    expect(dataFrames(fake.sent)).toHaveLength(0);
    expect(concat(dataFrames(fake.sent, 'data_stderr')).equals(Buffer.from(data))).toBe(true);
  });

  test('stream-channel / 中转端发流数据时看自己的发送积压（补充）：暂停期间排在后面的 END 也不先发，积压降下来后数据在前、END 在最后', async () => {
    const data = pattern(1000);
    const fake = setupFake(STREAM_BACKLOG_PAUSE_BYTES);
    const w = fake.stream.write(data);
    const e = fake.stream.end({ exitCode: 0, signal: null, timedOut: false });
    await sleep(SETTLE_MS);
    expect(fake.sent).toHaveLength(0);

    fake.backlog = 0;
    expect(await w).toBe(true);
    await e;
    expect(fake.sent.at(-1)!.op).toBe('end');
    expect(fake.sent.filter((f) => f.op === 'end')).toHaveLength(1);
    expect(concat(dataFrames(fake.sent)).equals(Buffer.from(data))).toBe(true);
  });

  test('stream-channel / 中转端发流数据时看自己的发送积压：额度够、积压低时照常发', async () => {
    const data = pattern(100 * 1024);
    const fake = setupFake(STREAM_BACKLOG_PAUSE_BYTES - 1);
    const start = Date.now();
    expect(await fake.stream.write(data)).toBe(true);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(concat(dataFrames(fake.sent)).equals(Buffer.from(data))).toBe(true);
  });
});
