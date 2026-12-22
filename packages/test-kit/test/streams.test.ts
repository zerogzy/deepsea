// 测试连接的流帧收发和慢读（p1b-files-and-streams 任务 3.1、3.2；design.md 决策 15）。
// 这里用一对本地的 ws 连接测 TestConnection 本身；经 test-kit 网关在两条测试连接之间转发流帧的用例，
// 要等管理端能转发流帧（任务 4.3）后才能跑，放在 gateway-streams.int.test.ts。
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { streamEndFrame, streamErrorFrame } from '../../protocol/src/index.ts';
import type { StreamFrame } from '../../protocol/src/index.ts';
import { readSlowly, TestConnection } from '../src/index.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

/** 一对本地连接：server 端和 client 端都包成 TestConnection，流帧格式相同。 */
async function pair(streamWithCid: boolean): Promise<{ a: TestConnection; b: TestConnection; serverWs: WebSocket }> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  await once(wss, 'listening');
  const port = (wss.address() as AddressInfo).port;
  const accepted = once(wss, 'connection') as Promise<[WebSocket]>;
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { perMessageDeflate: false });
  await once(ws, 'open');
  const [serverWs] = await accepted;
  const a = new TestConnection(serverWs, { streamWithCid });
  const b = new TestConnection(ws, { streamWithCid });
  cleanups.push(async () => {
    ws.terminate();
    serverWs.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  });
  return { a, b, serverWs };
}

const ALL: StreamFrame[] = [
  { op: 'data', streamId: 1, data: Uint8Array.from([1, 2, 3]) },
  { op: 'data_stderr', streamId: 2, data: new Uint8Array(65536).fill(7) },
  { op: 'credit', streamId: 3, credit: 131072 },
  streamEndFrame(4, { bytes: 3 }),
  streamEndFrame(5),
  streamErrorFrame(6, { code: 'CANCELLED', message: 'cancelled' }),
  { op: 'cancel', streamId: 0xffffffff },
];

test.each([false, true])('每种操作码的流帧收发后和发出的一致（带 cid：%s）', async (withCid) => {
  const { a, b } = await pair(withCid);
  for (const f of ALL) a.sendStream(withCid ? { ...f, cid: 'conn-1' } : f);
  for (const f of ALL) {
    const got = await b.nextStream((g) => g.streamId === f.streamId);
    expect(got).toEqual(withCid ? { ...f, cid: 'conn-1' } : f);
  }
});

test('next 仍按原样交出二进制消息；nextStream 不取走不合格的二进制消息和 JSON 帧', async () => {
  const { a, b } = await pair(false);
  a.sendRaw(Buffer.from('{"ch":"rpc"}'), { binary: true });
  a.send({ ch: 'rpc', id: 'x', result: {} });
  a.sendStream({ op: 'cancel', streamId: 9 });
  expect(await b.nextStream()).toEqual({ op: 'cancel', streamId: 9 });
  const bin = await b.next();
  expect(Buffer.isBuffer(bin)).toBe(true);
  expect(bin.toString('utf8')).toBe('{"ch":"rpc"}');
  expect(await b.next()).toEqual({ ch: 'rpc', id: 'x', result: {} });
  // 二进制的流帧也能用 next 原样取到
  a.sendStream({ op: 'cancel', streamId: 10 });
  const raw = await b.next();
  expect(Buffer.isBuffer(raw)).toBe(true);
  expect(b.decodeStream(raw)).toEqual({ op: 'cancel', streamId: 10 });
});

test('不带 cid 的连接不把带 cid 的帧当成合格的流帧，反之亦然', async () => {
  const { a, b } = await pair(false);
  a.sendStream({ op: 'cancel', streamId: 1, cid: 'c1' });
  a.sendStream({ op: 'cancel', streamId: 2 });
  expect((await b.nextStream()).streamId).toBe(2);
  await b.expectNoStream(() => true, 100);
});

test('expectNoStream 遇到满足条件的流帧报错', async () => {
  const { a, b } = await pair(true);
  a.sendStream({ op: 'credit', streamId: 1, credit: 1, cid: 'c1' });
  await expect(b.expectNoStream((f) => f.op === 'credit', 200)).rejects.toThrow(/unexpected frame: <binary/);
});

const MiB = 1024 * 1024;

/** server 端一次写出 4 MiB（64 帧 × 64 KiB），返回 b 收齐所用的毫秒数。 */
async function timeToReceive4MiB(serverWs: WebSocket, b: TestConnection): Promise<number> {
  const before = b.frames.length;
  const chunk = Buffer.alloc(64 * 1024, 1);
  const start = performance.now();
  for (let i = 0; i < 64; i++) serverWs.send(chunk, { binary: true });
  while (b.frames.length < before + 64) await new Promise((r) => setTimeout(r, 2));
  return performance.now() - start;
}

test('readSlowly：开启后收 4 MiB 比不开启慢，暂停期间收不到；停止后恢复正常速度', async () => {
  const { b, serverWs } = await pair(false);
  const normal = await timeToReceive4MiB(serverWs, b);

  // 开始就是暂停 400 ms：这段时间一帧也收不到，所以收齐至少要 400 ms
  const stop = readSlowly(b, { resumeMs: 5, pauseMs: 400 });
  const before = b.frames.length;
  const start = performance.now();
  const chunk = Buffer.alloc(64 * 1024, 1);
  for (let i = 0; i < 64; i++) serverWs.send(chunk, { binary: true });
  await new Promise((r) => setTimeout(r, 300));
  expect(b.frames.length).toBe(before);
  while (b.frames.length < before + 64) await new Promise((r) => setTimeout(r, 2));
  const slow = performance.now() - start;
  expect(slow).toBeGreaterThan(normal * 2);

  stop();
  stop(); // 可以重复调用
  const after = await timeToReceive4MiB(serverWs, b);
  expect(after).toBeLessThan(slow / 2);
});

test('readSlowly 的参数必须是正数', async () => {
  const { b } = await pair(false);
  expect(() => readSlowly(b, { resumeMs: 0, pauseMs: 10 })).toThrow(RangeError);
  expect(() => readSlowly(b, { resumeMs: 10, pauseMs: Number.NaN })).toThrow(RangeError);
});
