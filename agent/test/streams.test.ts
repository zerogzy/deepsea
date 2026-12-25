// 中转端流管理的单元测试（p1b-files-and-streams 任务 6.3，design.md 决策 3、4）：假的发送函数和积压。
import {
  STREAM_CREDIT_BATCH_BYTES,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  parseStreamEndPayload,
  parseStreamErrorPayload,
} from '@deepsea/protocol';
import type { AgentStreamFrame } from '@deepsea/protocol';
import { describe, expect, test } from 'vitest';
import { RpcFailure } from '../src/connection.ts';
import { STREAM_BACKLOG_PAUSE_BYTES, StreamManager } from '../src/streams.ts';
import type { AbortReason } from '../src/streams.ts';

function setup() {
  const sent: AgentStreamFrame[] = [];
  const state = { backlog: 0 };
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const push = (event: string, fields?: Record<string, unknown>) => logs.push({ event, ...(fields === undefined ? {} : { fields }) });
  const streams = new StreamManager({
    send: (f) => {
      sent.push(f);
      return true;
    },
    backlog: () => state.backlog,
    logger: { info: push, warn: push, error: push },
  });
  return { streams, sent, state, logs };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const errorCode = (f: AgentStreamFrame | undefined) =>
  f?.op === 'error' ? (parseStreamErrorPayload(f.payload) as { ok: true; error: { code: string } }).error.code : undefined;

describe('打开中', () => {
  test('打开中收到 CANCEL：不发帧；打开完成时收尾并抛 CANCELLED', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.handleFrame({ op: 'cancel', streamId: 1, cid: 'c1' });
    expect(sent).toEqual([]);
    expect(reasons).toEqual([]);
    let thrown: unknown;
    try {
      h.throwIfCancelled();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RpcFailure);
    expect((thrown as RpcFailure).error.code).toBe('CANCELLED');
    expect(reasons).toEqual(['cancel']);
    expect(h.ended).toBe(true);
    expect(streams.size).toBe(0);
    // 连接层随后回错误、调 openFailed：没有别的动作
    streams.openFailed('c1', 1);
    await tick();
    expect(sent).toEqual([]);
  });

  test('没被取消时 throwIfCancelled 不抛', () => {
    const { streams } = setup();
    const h = streams.register('c1', 1, 'out');
    expect(() => h.throwIfCancelled()).not.toThrow();
  });

  test('打开中使用端断开：收尾为 client_gone，throwIfCancelled 抛 CANCELLED', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.dropClient('c1');
    expect(reasons).toEqual(['client_gone']);
    expect(() => h.throwIfCancelled()).toThrow(RpcFailure);
    expect(sent).toEqual([]);
  });

  test('结果发出前写的数据排着，opened 之后才发出', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    const done = h.write(new Uint8Array([1, 2, 3]));
    await tick();
    expect(sent).toEqual([]);
    streams.opened('c1', 1);
    expect(await done).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ op: 'data', streamId: 1, cid: 'c1' });
  });

  test('打开中收到的其他帧按违规处理：opened 之后发 ERROR BAD_REQUEST 并收尾', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.handleFrame({ op: 'credit', streamId: 1, credit: 10, cid: 'c1' });
    expect(sent).toEqual([]);
    streams.opened('c1', 1);
    expect(errorCode(sent[0])).toBe('BAD_REQUEST');
    expect(reasons).toEqual(['violation']);
  });

  test('打开失败：以 open_failed 收尾，不发帧', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.openFailed('c1', 1);
    expect(reasons).toEqual(['open_failed']);
    expect(sent).toEqual([]);
    expect(streams.size).toBe(0);
  });

  test('streamId 重复时 register 抛 BAD_REQUEST，随后的 openFailed 不影响已打开的那个流', () => {
    const { streams } = setup();
    const first = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    expect(() => streams.register('c1', 1, 'out')).toThrow(RpcFailure);
    streams.openFailed('c1', 1);
    expect(first.ended).toBe(false);
    expect(streams.size).toBe(1);
  });

  test('streamId 重复、前一个还在打开中：另一次请求的 openFailed、opened 都不影响它（统一审查第 1 轮 F-agent-2）', async () => {
    const { streams, sent } = setup();
    const tokenA = {};
    const tokenB = {};
    const first = streams.register('c1', 1, 'out', tokenA);
    expect(() => streams.register('c1', 1, 'out', tokenB)).toThrow(RpcFailure);
    // 第二次请求的失败按它自己的标记通知：不碰第一个
    streams.openFailed('c1', 1, tokenB);
    expect(first.ended).toBe(false);
    expect(streams.size).toBe(1);
    // 别的请求（比如管理端重启后 cid 重用）的 opened 也不碰它
    streams.opened('c1', 1, tokenB);
    void first.write(new Uint8Array([1]));
    await tick();
    expect(sent).toEqual([]);
    // 自己的 opened 才让它打开，排着的数据发出
    streams.opened('c1', 1, tokenA);
    await tick();
    expect(sent.map((f) => f.op)).toEqual(['data']);
  });

  test('同一个 cid 上第 9 个流 register 抛 BAD_REQUEST；别的 cid 不受影响', () => {
    const { streams } = setup();
    for (let i = 1; i <= 8; i++) streams.register('c1', i, 'out');
    expect(() => streams.register('c1', 9, 'out')).toThrow(RpcFailure);
    expect(() => streams.register('c2', 9, 'out')).not.toThrow();
  });
});

describe('收到的帧', () => {
  test('未登记的流的帧被丢弃，不写日志', () => {
    const { streams, sent, logs } = setup();
    streams.handleFrame({ op: 'credit', streamId: 5, credit: 10, cid: 'c1' });
    streams.handleFrame({ op: 'cancel', streamId: 5, cid: 'c1' });
    streams.handleFrame({ op: 'data', streamId: 5, data: new Uint8Array(1), cid: 'c1' });
    expect(sent).toEqual([]);
    expect(logs).toEqual([]);
  });

  test('别的 cid 上同一个 streamId 的帧不算这个流的', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    streams.handleFrame({ op: 'cancel', streamId: 1, cid: 'c2' });
    expect(h.ended).toBe(false);
    expect(sent).toEqual([]);
  });

  test.each([
    ['data', { op: 'data', data: new Uint8Array(1) }],
    ['end', { op: 'end', payload: new Uint8Array(0) }],
    ['error', { op: 'error', payload: new Uint8Array(0) }],
    ['data_stderr', { op: 'data_stderr', data: new Uint8Array(1) }],
  ] as const)("'out' 方向的流收到 %s：ERROR BAD_REQUEST，以 violation 收尾，日志不含载荷", (_name, frame) => {
    const { streams, sent, logs } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.handleFrame({ ...frame, streamId: 1, cid: 'c1' } as AgentStreamFrame);
    expect(sent).toHaveLength(1);
    expect(errorCode(sent[0])).toBe('BAD_REQUEST');
    expect(reasons).toEqual(['violation']);
    expect(logs.find((l) => l.event === 'stream_violation')?.fields).toEqual({ cid: 'c1', streamId: 1, reason: 'unexpected_op' });
  });

  test.each([
    ['credit', { op: 'credit', credit: 1 }],
    ['error', { op: 'error', payload: new Uint8Array(0) }],
    ['data_stderr', { op: 'data_stderr', data: new Uint8Array(1) }],
  ] as const)("'in' 方向的流收到 %s：ERROR BAD_REQUEST", (_name, frame) => {
    const { streams, sent } = setup();
    streams.register('c1', 1, 'in');
    streams.opened('c1', 1);
    streams.handleFrame({ ...frame, streamId: 1, cid: 'c1' } as AgentStreamFrame);
    expect(errorCode(sent[0])).toBe('BAD_REQUEST');
  });

  test("'in' 方向 END 之后又收到 DATA：违规", () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'in');
    streams.opened('c1', 1);
    let ends = 0;
    h.onEnd(() => ends++);
    streams.handleFrame({ op: 'end', streamId: 1, payload: new Uint8Array(0), cid: 'c1' });
    expect(ends).toBe(1);
    streams.handleFrame({ op: 'data', streamId: 1, data: new Uint8Array(1), cid: 'c1' });
    expect(errorCode(sent[0])).toBe('BAD_REQUEST');
  });

  test('CANCEL：ERROR CANCELLED，以 cancel 收尾，之后 write 返回 false、end 不发帧', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    streams.handleFrame({ op: 'cancel', streamId: 1, cid: 'c1' });
    expect(errorCode(sent[0])).toBe('CANCELLED');
    expect(reasons).toEqual(['cancel']);
    expect(await h.write(new Uint8Array(4))).toBe(false);
    await h.end({ bytes: 0 });
    expect(sent).toHaveLength(1);
  });
});

describe("额度（'out'）", () => {
  test('按 64 KiB 切帧，发满窗口后停下；补额度后接着发，数据不缺不重', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    const total = STREAM_WINDOW_BYTES + 100_000;
    const data = new Uint8Array(total).map((_, i) => i % 251);
    let done = false;
    const p = h.write(data).then((r) => ((done = true), r));
    await tick();
    const bytes = () => sent.reduce((n, f) => n + (f.op === 'data' ? f.data.byteLength : 0), 0);
    expect(bytes()).toBe(STREAM_WINDOW_BYTES);
    expect(sent.every((f) => f.op === 'data' && f.data.byteLength <= STREAM_MAX_DATA_BYTES)).toBe(true);
    expect(done).toBe(false);
    streams.handleFrame({ op: 'credit', streamId: 1, credit: STREAM_CREDIT_BATCH_BYTES, cid: 'c1' });
    expect(await p).toBe(true);
    expect(bytes()).toBe(total);
    const joined = Buffer.concat(sent.map((f) => (f.op === 'data' ? f.data : new Uint8Array(0))));
    expect(Buffer.compare(joined, Buffer.from(data))).toBe(0);
  });

  test('收到的额度合计超过已发出的：违规', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    await h.write(new Uint8Array(100));
    streams.handleFrame({ op: 'credit', streamId: 1, credit: 100, cid: 'c1' });
    expect(h.ended).toBe(false);
    streams.handleFrame({ op: 'credit', streamId: 1, credit: 1, cid: 'c1' });
    expect(errorCode(sent.at(-1))).toBe('BAD_REQUEST');
    expect(h.ended).toBe(true);
  });

  test('stdout、stderr 两路按调用顺序排队，END 排在数据之后', async () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    void h.write(new Uint8Array([1]));
    void h.write(new Uint8Array([2]), { stderr: true });
    await h.end({ exitCode: 0 });
    expect(sent.map((f) => f.op)).toEqual(['data', 'data_stderr', 'end']);
    const end = sent[2]!;
    expect(end.op === 'end' && parseStreamEndPayload(end.payload)).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(streams.size).toBe(0);
  });

  test('等额度期间被取消：write 返回 false', async () => {
    const { streams } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    const p = h.write(new Uint8Array(STREAM_WINDOW_BYTES + 1));
    await tick();
    streams.handleFrame({ op: 'cancel', streamId: 1, cid: 'c1' });
    expect(await p).toBe(false);
  });
});

describe('发数据前看积压', () => {
  test('积压不低于 1 MiB 时不发，降下来后接着发', async () => {
    const { streams, sent, state } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    state.backlog = STREAM_BACKLOG_PAUSE_BYTES;
    const p = h.write(new Uint8Array(10));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent).toEqual([]);
    state.backlog = STREAM_BACKLOG_PAUSE_BYTES - 1;
    expect(await p).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test('END 不等积压', async () => {
    const { streams, sent, state } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    state.backlog = 10 * STREAM_BACKLOG_PAUSE_BYTES;
    await h.end({ bytes: 0 });
    expect(sent.map((f) => f.op)).toEqual(['end']);
  });
});

describe("额度（'in'）", () => {
  test('收到的数据交给 onData（拷贝）；消费满 128 KiB 补一次额度', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'in');
    streams.opened('c1', 1);
    const got: Uint8Array[] = [];
    h.onData((d) => got.push(d));
    const buf = new Uint8Array(STREAM_MAX_DATA_BYTES).fill(9);
    streams.handleFrame({ op: 'data', streamId: 1, data: buf, cid: 'c1' });
    buf.fill(0);
    expect(got[0]![0]).toBe(9);
    h.consumed(STREAM_CREDIT_BATCH_BYTES - 1);
    expect(sent).toEqual([]);
    h.consumed(1);
    expect(sent).toEqual([{ op: 'credit', streamId: 1, credit: STREAM_CREDIT_BATCH_BYTES, cid: 'c1' }]);
  });

  test('onData 注册之前收到的数据先存着，注册时按顺序交出', () => {
    const { streams } = setup();
    const h = streams.register('c1', 1, 'in');
    streams.opened('c1', 1);
    streams.handleFrame({ op: 'data', streamId: 1, data: new Uint8Array([1]), cid: 'c1' });
    streams.handleFrame({ op: 'data', streamId: 1, data: new Uint8Array([2]), cid: 'c1' });
    const got: number[] = [];
    h.onData((d) => got.push(d[0]!));
    expect(got).toEqual([1, 2]);
  });

  test('收到的数据超过窗口加已补额度：违规', () => {
    const { streams, sent } = setup();
    const h = streams.register('c1', 1, 'in');
    streams.opened('c1', 1);
    h.onData(() => {});
    const chunk = new Uint8Array(STREAM_MAX_DATA_BYTES);
    for (let i = 0; i < STREAM_WINDOW_BYTES / STREAM_MAX_DATA_BYTES; i++) streams.handleFrame({ op: 'data', streamId: 1, data: chunk, cid: 'c1' });
    expect(h.ended).toBe(false);
    h.consumed(STREAM_CREDIT_BATCH_BYTES);
    // 补了 128 KiB，可以再收 128 KiB
    streams.handleFrame({ op: 'data', streamId: 1, data: chunk, cid: 'c1' });
    streams.handleFrame({ op: 'data', streamId: 1, data: chunk, cid: 'c1' });
    expect(h.ended).toBe(false);
    streams.handleFrame({ op: 'data', streamId: 1, data: new Uint8Array(1), cid: 'c1' });
    expect(errorCode(sent.at(-1))).toBe('BAD_REQUEST');
  });
});

describe('断开', () => {
  test('dropClient 只结束这个 cid 的流，不发帧；dropAll 结束全部', () => {
    const { streams, sent } = setup();
    const a = streams.register('c1', 1, 'out');
    const b = streams.register('c2', 1, 'in');
    streams.opened('c1', 1);
    streams.opened('c2', 1);
    const reasons: string[] = [];
    a.onAbort((r) => reasons.push(`a:${r}`));
    b.onAbort((r) => reasons.push(`b:${r}`));
    streams.dropClient('c1');
    expect(reasons).toEqual(['a:client_gone']);
    streams.dropAll();
    expect(reasons).toEqual(['a:client_gone', 'b:disconnect']);
    expect(sent).toEqual([]);
    expect(streams.size).toBe(0);
  });

  test('已经收尾的流上注册 onAbort：在微任务里调用一次', async () => {
    const { streams } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.dropAll();
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    expect(reasons).toEqual([]);
    await tick();
    expect(reasons).toEqual(['disconnect']);
  });

  test('正常结束的流不调收尾回调', async () => {
    const { streams } = setup();
    const h = streams.register('c1', 1, 'out');
    streams.opened('c1', 1);
    const reasons: AbortReason[] = [];
    h.onAbort((r) => reasons.push(r));
    await h.end({});
    streams.dropAll();
    await tick();
    expect(reasons).toEqual([]);
  });
});
