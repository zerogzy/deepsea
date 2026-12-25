// 场景测试：管理端网关转发流帧
// 依据：gateway-routing 规格「流只在打开它的使用端连接和中转端之间转发」「每条使用端连接的流有上限」「流帧的方向」
// 「中转端离线时结束经过它的流」；stream-channel 规格「流帧是二进制消息」（管理端和中转端之间的帧带 cid）、
// 「操作码和载荷」（格式不对的流帧，管理端这一侧）；设计决策 4（管理端：登记、注销、未登记的帧悄悄丢弃不写日志）。
//
// 做法：中转端用测试连接模拟，自己读管理端转来的请求（带 cid、换过的 id），自己回 RPC 结果和流帧。
// "丢弃"类断言都配一个对照：同一连接上、在被丢弃的帧之后发出的合法帧确实到了（同一条连接上管理端按顺序处理、
// 按顺序转发，对照帧到了就说明前面的帧如果被转发也早该到了）。
import { afterEach, describe, expect, test } from 'vitest';
import {
  MAX_STREAMS_PER_CONNECTION,
  STREAM_OPCODES,
  encodeStreamFrame,
  parseStreamEndPayload,
  parseStreamErrorPayload,
  streamEndFrame,
  streamErrorFrame,
} from '@deepsea/protocol';
import type { StreamFrame, StreamMethod } from '@deepsea/protocol';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedStreamFrame, TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, isResponse, isStatus, sendRpc, waitFrameAfter } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const text = (u: Uint8Array): string => Buffer.from(u).toString('utf8');

function openParams(method: StreamMethod, streamId: number): Record<string, unknown> {
  switch (method) {
    case 'exec.stream':
      return { streamId, command: 'cat' };
    case 'fs.download':
      return { streamId, path: '/tmp/deepsea-test-download' };
    case 'fs.upload':
      return { streamId, path: '/tmp/deepsea-test-upload' };
  }
}

function openResult(method: StreamMethod): unknown {
  return method === 'fs.download' ? { size: 3, mtimeMs: 0 } : {};
}

/** 中转端收到的、打开给定流的请求。 */
const isOpenRequest = (method: StreamMethod, streamId: number) => (f: unknown) =>
  isRequest(f) && (f as any).method === method && (f as any).params?.streamId === streamId;

/**
 * 使用端打开一个流：发打开请求，模拟中转端回成功结果，等使用端收到结果。返回中转端看到的这条使用端连接的 cid。
 */
async function openStream(client: TestConnection, agent: TestConnection, method: StreamMethod, streamId: number, rpcId = `open-${streamId}`): Promise<string> {
  sendRpc(client, rpcId, method, openParams(method, streamId));
  const req = await agent.next(isOpenRequest(method, streamId));
  expect(typeof req.cid).toBe('string');
  agent.send({ ch: 'rpc', id: req.id, result: openResult(method) });
  const res = await client.next(isResponse(rpcId));
  expect(res.error).toBeUndefined();
  return req.cid as string;
}

/** 流帧谓词：给定操作码和流 ID。 */
const sf = (op: StreamFrame['op'], streamId: number) => (f: ReceivedStreamFrame) => f.op === op && f.streamId === streamId;
/** 流帧谓词：给定流 ID 的任意帧。 */
const sid = (streamId: number) => (f: ReceivedStreamFrame) => f.streamId === streamId;
/** DATA 帧，载荷是给定文本。 */
const dataFrame = (streamId: number, s: string): StreamFrame => ({ op: 'data', streamId, data: enc(s) });

/** 按"使用端⇄管理端"格式手拼流帧字节（可以拼出不合格的）。 */
function rawClientFrame(version: number, opcode: number, streamId: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(6 + payload.byteLength);
  out[0] = version;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, streamId >>> 0);
  out.set(payload, 6);
  return out;
}

/** 按"管理端⇄中转端"格式手拼流帧字节。cidField 是 cid 长度字节加 cid 的原始字节（可以拼出不合格的）。 */
function rawAgentFrame(version: number, opcode: number, streamId: number, cidField: Uint8Array, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const out = new Uint8Array(6 + cidField.byteLength + payload.byteLength);
  out[0] = version;
  out[1] = opcode;
  new DataView(out.buffer).setUint32(2, streamId >>> 0);
  out.set(cidField, 6);
  out.set(payload, 6 + cidField.byteLength);
  return out;
}

/** 合规的 cid 字段：长度字节加 ASCII。 */
function cidField(cid: string): Uint8Array {
  const out = new Uint8Array(1 + cid.length);
  out[0] = cid.length;
  for (let i = 0; i < cid.length; i++) out[i + 1] = cid.charCodeAt(i);
  return out;
}

/** 从 frame_dropped 日志条数。 */
const droppedCount = (g: TestGateway, path?: string): number =>
  g.logs().filter((e) => e.event === 'frame_dropped' && (path === undefined || e.path === path)).length;

describe('gateway-routing / 流只在打开它的使用端连接和中转端之间转发 / 使用端对没打开的流发帧', () => {
  test('使用端对从没打开过的流 ID 发 DATA：中转端收不到，使用端连接保持', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.upload', 1);

    a.sendStream(dataFrame(99, 'never-opened'));
    // 对照：同一连接上紧接着对已打开的流发的 DATA 能到，并且带着这条连接的 cid
    a.sendStream(dataFrame(1, 'opened'));
    const ok = await A.nextStream(sf('data', 1));
    expect(ok.cid).toBe(cid);
    expect(text((ok as { data: Uint8Array }).data)).toBe('opened');

    await A.expectNoStream(sid(99), 200);
    expect(a.isOpen).toBe(true);
    // 连接照常可用
    sendRpc(a, 'after', 'session.list', {});
    const req = await A.next((f) => isRequest(f) && f.method === 'session.list');
    A.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await a.next(isResponse('after'))).result).toEqual({ sessions: [] });
  });

  test('同一台中转端的另一个使用端对别人打开的流 ID 发 DATA：中转端收不到', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
    });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');
    const cid1 = await openStream(c1, A, 'fs.upload', 5);
    const cid2 = await openStream(c2, A, 'fs.upload', 6);
    expect(cid2).not.toBe(cid1);

    c2.sendStream(dataFrame(5, 'from-c2'));
    c2.sendStream(dataFrame(6, 'c2-own'));
    const ok = await A.nextStream(sf('data', 6));
    expect(ok.cid).toBe(cid2);
    await A.expectNoStream(sid(5), 200);
    expect(c2.isOpen).toBe(true);
  });
});

describe('gateway-routing / 流只在打开它的使用端连接和中转端之间转发 / 中转端对别的连接发流帧', () => {
  async function twoPairs() {
    gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
    const A = await gw.connectAgent('agent-a');
    const B = await gw.connectAgent('agent-b');
    const a = await gw.connectClient('client-agent-a');
    const b = await gw.connectClient('client-agent-b');
    return { A, B, a, b };
  }

  test('中转端 B 发出 cid 是绑定 A 的使用端连接的流帧：丢弃，任何使用端都收不到', async () => {
    const { A, B, a, b } = await twoPairs();
    const aCid = await openStream(a, A, 'fs.download', 1);
    const bCid = await openStream(b, B, 'fs.download', 1);

    B.sendStream({ ...dataFrame(1, 'forged-by-B'), cid: aCid });
    B.sendStream({ ...streamEndFrame(1, { bytes: 3 }), cid: aCid });
    // 对照：B 发给自己的使用端的帧能到（B 的连接上，排在伪造帧之后）
    B.sendStream({ ...dataFrame(1, 'B-own'), cid: bCid });
    const bOwn = await b.nextStream(sf('data', 1));
    expect(text((bOwn as { data: Uint8Array }).data)).toBe('B-own');
    // 对照：A 发给 a 的帧能到
    A.sendStream({ ...dataFrame(1, 'A-real'), cid: aCid });
    const aReal = await a.nextStream(sf('data', 1));
    expect(text((aReal as { data: Uint8Array }).data)).toBe('A-real');

    await Promise.all([a.expectNoStream(() => true, 300), b.expectNoStream(() => true, 300)]);
    expect(a.frames.some((f) => Buffer.isBuffer(f) && f.includes(Buffer.from('forged-by-B')))).toBe(false);
    expect(b.frames.some((f) => Buffer.isBuffer(f) && f.includes(Buffer.from('forged-by-B')))).toBe(false);
  });

  test('cid 正确，但这条连接上没有登记这个流 ID：丢弃，使用端收不到', async () => {
    const { A, a } = await twoPairs();
    const aCid = await openStream(a, A, 'fs.download', 1);

    A.sendStream({ ...dataFrame(2, 'unregistered'), cid: aCid });
    A.sendStream({ ...streamEndFrame(3), cid: aCid });
    A.sendStream({ ...dataFrame(1, 'registered'), cid: aCid });
    const ok = await a.nextStream(sf('data', 1));
    expect(text((ok as { data: Uint8Array }).data)).toBe('registered');
    await a.expectNoStream(() => true, 300);
  });

  test('cid 不是任何在线的使用端连接：丢弃，使用端收不到', async () => {
    const { A, a } = await twoPairs();
    const aCid = await openStream(a, A, 'fs.download', 1);

    A.sendStream({ ...dataFrame(1, 'no-such-cid'), cid: `${aCid}x` });
    A.sendStream({ ...dataFrame(1, 'real'), cid: aCid });
    const ok = await a.nextStream(sf('data', 1));
    expect(text((ok as { data: Uint8Array }).data)).toBe('real');
    await a.expectNoStream(() => true, 300);
  });
});

describe('gateway-routing / 流只在打开它的使用端连接和中转端之间转发 / 流结束后的帧', () => {
  test.each([
    ['END', (id: number) => streamEndFrame(id, { bytes: 3 })],
    ['ERROR', (id: number) => streamErrorFrame(id, { code: 'INTERNAL', message: 'boom' })],
  ] as const)('中转端发了 %s 之后又发这个流的 DATA：丢弃，使用端收不到', async (_name, terminal) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);
    await openStream(a, A, 'fs.download', 2);

    // 前提：结束前 DATA 能到
    A.sendStream({ ...dataFrame(1, 'abc'), cid });
    await a.nextStream(sf('data', 1));
    A.sendStream({ ...terminal(1), cid });
    const t = await a.nextStream(sid(1));
    expect(t.op).toBe(terminal(1).op);

    A.sendStream({ ...dataFrame(1, 'after-terminal'), cid });
    // 对照：排在后面的另一个流的 DATA 能到
    A.sendStream({ ...dataFrame(2, 'sentinel'), cid });
    await a.nextStream(sf('data', 2));
    await a.expectNoStream(sid(1), 200);
  });
});

describe('gateway-routing / 流只在打开它的使用端连接和中转端之间转发 / 打开失败后的帧', () => {
  test('中转端对 fs.download 回了错误，之后又发这个流 ID 的 DATA：丢弃，使用端收不到', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 2);

    sendRpc(a, 'dl-1', 'fs.download', openParams('fs.download', 1));
    const req = await A.next(isOpenRequest('fs.download', 1));
    A.send({ ch: 'rpc', id: req.id, error: { code: 'FS_FAILED', message: 'no such file', data: { reason: 'not_found' } } });
    const res = await a.next(isResponse('dl-1'));
    expect(res.error.code).toBe('FS_FAILED');

    A.sendStream({ ...dataFrame(1, 'after-failure'), cid });
    A.sendStream({ ...dataFrame(2, 'sentinel'), cid });
    await a.nextStream(sf('data', 2));
    await a.expectNoStream(sid(1), 200);
  });

  // 设计决策 4：打开的 RPC 回了错误就注销，这个 streamId 可以重新使用
  test('打开的 RPC 回错误后，同一个流 ID 可以重新打开，新流照常转发', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');

    sendRpc(a, 'dl-1', 'fs.download', openParams('fs.download', 1));
    const req = await A.next(isOpenRequest('fs.download', 1));
    A.send({ ch: 'rpc', id: req.id, error: { code: 'FS_FAILED', message: 'no such file', data: { reason: 'not_found' } } });
    expect((await a.next(isResponse('dl-1'))).error.code).toBe('FS_FAILED');

    const cid = await openStream(a, A, 'fs.download', 1, 'dl-1-again');
    A.sendStream({ ...dataFrame(1, 'second-try'), cid });
    const f = await a.nextStream(sf('data', 1));
    expect(text((f as { data: Uint8Array }).data)).toBe('second-try');
  });
});

describe('gateway-routing / 每条使用端连接的流有上限 / 第 9 个流', () => {
  test('已有 8 个还没结束的流，再发 fs.download：立即收到 BAD_REQUEST，中转端收不到', async () => {
    expect(MAX_STREAMS_PER_CONNECTION).toBe(8);
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const methods: StreamMethod[] = ['fs.download', 'fs.upload', 'exec.stream'];
    for (let i = 1; i <= 8; i++) await openStream(a, A, methods[i % 3]!, i);

    sendRpc(a, 'ninth', 'fs.download', openParams('fs.download', 9));
    const res = await a.next(isResponse('ninth'), 1000);
    expect(res.error.code).toBe('BAD_REQUEST');
    expect(res.result).toBeUndefined();
    await A.expectNoFrame(isOpenRequest('fs.download', 9), 300);
  });
});

describe('gateway-routing / 每条使用端连接的流有上限 / 流 ID 重复', () => {
  test('用还没结束的流的 ID 再发 exec.stream：立即收到 BAD_REQUEST，中转端收不到，原来的流不受影响', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'exec.stream', 1);

    sendRpc(a, 'dup', 'exec.stream', openParams('exec.stream', 1));
    const res = await a.next(isResponse('dup'), 1000);
    expect(res.error.code).toBe('BAD_REQUEST');
    await A.expectNoFrame(isOpenRequest('exec.stream', 1), 300);

    // 原来的流照常双向转发
    A.sendStream({ ...dataFrame(1, 'still-alive'), cid });
    const d = await a.nextStream(sf('data', 1));
    expect(text((d as { data: Uint8Array }).data)).toBe('still-alive');
    a.sendStream({ op: 'credit', streamId: 1, credit: 11 });
    const c = await A.nextStream(sf('credit', 1));
    expect(c).toMatchObject({ op: 'credit', streamId: 1, credit: 11, cid });
    A.sendStream({ ...streamEndFrame(1, { exitCode: 0, signal: null, timedOut: false }), cid });
    expect((await a.nextStream(sid(1))).op).toBe('end');
  });

  test('打开还没得到结果的流也算未结束：用它的 ID 再发 fs.download 收到 BAD_REQUEST', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    sendRpc(a, 'first', 'fs.upload', openParams('fs.upload', 3));
    const req = await A.next(isOpenRequest('fs.upload', 3));

    sendRpc(a, 'dup', 'fs.download', openParams('fs.download', 3));
    const res = await a.next(isResponse('dup'), 1000);
    expect(res.error.code).toBe('BAD_REQUEST');
    await A.expectNoFrame(isOpenRequest('fs.download', 3), 300);

    // 原来的打开照常完成
    A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await a.next(isResponse('first'))).result).toEqual({});
  });
});

describe('gateway-routing / 每条使用端连接的流有上限 / 结束一个后可以再开', () => {
  test.each([
    ['END', (id: number) => streamEndFrame(id, { bytes: 0 })],
    ['ERROR', (id: number) => streamErrorFrame(id, { code: 'FS_FAILED', message: 'read failed', data: { reason: 'other' } })],
  ] as const)('达到 8 个后其中一个收到 %s，再发 fs.download：转给了中转端', async (_name, terminal) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    let cid = '';
    for (let i = 1; i <= 8; i++) cid = await openStream(a, A, 'fs.download', i);

    // 前提：此时第 9 个被拒绝
    sendRpc(a, 'ninth-early', 'fs.download', openParams('fs.download', 9));
    expect((await a.next(isResponse('ninth-early'))).error.code).toBe('BAD_REQUEST');

    A.sendStream({ ...terminal(4), cid });
    expect((await a.nextStream(sid(4))).op).toBe(terminal(4).op);

    sendRpc(a, 'ninth', 'fs.download', openParams('fs.download', 9));
    const req = await A.next(isOpenRequest('fs.download', 9));
    expect(req.cid).toBe(cid);
    A.send({ ch: 'rpc', id: req.id, result: openResult('fs.download') });
    expect((await a.next(isResponse('ninth'))).error).toBeUndefined();
  });
});

describe('gateway-routing / 流帧的方向 / 使用端发 ERROR 帧', () => {
  test.each([
    ['ERROR', (id: number): StreamFrame => streamErrorFrame(id, { code: 'INTERNAL', message: 'client says error' })],
    ['DATA_STDERR', (id: number): StreamFrame => ({ op: 'data_stderr', streamId: id, data: enc('client-stderr') })],
  ] as const)('使用端在已打开的流上发 %s：中转端收不到，这个流照常进行', async (_name, bad) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.upload', 1);

    a.sendStream(bad(1));
    // 对照：排在后面的 DATA 能到
    a.sendStream(dataFrame(1, 'after'));
    const d = await A.nextStream(sid(1));
    expect(d.op).toBe('data');
    expect(text((d as { data: Uint8Array }).data)).toBe('after');
    await A.expectNoStream((f) => f.op === bad(1).op, 200);

    // 流照常进行：中转端的 CREDIT、END 照常到使用端
    A.sendStream({ op: 'credit', streamId: 1, credit: 5, cid });
    expect(await a.nextStream(sf('credit', 1))).toMatchObject({ credit: 5 });
    a.sendStream(streamEndFrame(1));
    expect((await A.nextStream(sf('end', 1))).cid).toBe(cid);
    A.sendStream({ ...streamEndFrame(1, { bytes: 5 }), cid });
    expect((await a.nextStream(sf('end', 1))).op).toBe('end');
  });
});

describe('gateway-routing / 流帧的方向 / 中转端发 CANCEL 帧', () => {
  test('中转端在已打开的流上发 CANCEL：使用端收不到', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);

    A.sendStream({ op: 'cancel', streamId: 1, cid });
    A.sendStream({ ...dataFrame(1, 'after'), cid });
    const d = await a.nextStream(sid(1));
    expect(d.op).toBe('data');
    expect(text((d as { data: Uint8Array }).data)).toBe('after');
    await a.expectNoStream((f) => f.op === 'cancel', 200);
  });
});

describe('gateway-routing / 中转端离线时结束经过它的流 / 下载中中转端断线', () => {
  test('使用端收到这个流的 ERROR AGENT_OFFLINE 和 online=false；中转端重新上线后也收不到这个流的帧', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);
    A.sendStream({ ...dataFrame(1, 'part'), cid });
    await a.nextStream(sf('data', 1));

    A.terminate();
    const [err, status] = await Promise.all([a.nextStream(sid(1)), a.next(isStatus(false))]);
    expect(err.op).toBe('error');
    const parsed = parseStreamErrorPayload((err as { payload: Uint8Array }).payload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.error.code).toBe('AGENT_OFFLINE');
    expect(status).toEqual({ ch: 'ctl', type: 'agent_status', online: false });

    // 重新上线后，新连接再发这个流的帧也到不了
    const mark = a.frames.length;
    const A2 = await gw.connectAgent('agent-a');
    await waitFrameAfter(a, mark, isStatus(true));
    const cid2 = await openStream(a, A2, 'fs.download', 2);
    expect(cid2).toBe(cid);
    A2.sendStream({ ...dataFrame(1, 'stale'), cid });
    A2.sendStream({ ...streamEndFrame(1, { bytes: 4 }), cid });
    A2.sendStream({ ...dataFrame(2, 'sentinel'), cid });
    await a.nextStream(sf('data', 2));
    await a.expectNoStream(sid(1), 200);
  });

  test('绑定它的每条使用端连接上每个还没结束的流都收到一个 ERROR AGENT_OFFLINE；已结束的流不收', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
    });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');
    const cid1 = await openStream(c1, A, 'fs.download', 1);
    await openStream(c1, A, 'exec.stream', 2);
    await openStream(c1, A, 'fs.upload', 3);
    await openStream(c2, A, 'fs.download', 1);
    // c1 的流 3 已经结束
    A.sendStream({ ...streamEndFrame(3, { bytes: 0 }), cid: cid1 });
    await c1.nextStream(sf('end', 3));

    A.terminate();
    await Promise.all([c1.next(isStatus(false)), c2.next(isStatus(false))]);
    const errCode = async (c: TestConnection, id: number): Promise<string | undefined> => {
      const f = await c.nextStream(sid(id));
      expect(f.op).toBe('error');
      const p = parseStreamErrorPayload((f as { payload: Uint8Array }).payload);
      return p.ok ? p.error.code : undefined;
    };
    expect(await errCode(c1, 1)).toBe('AGENT_OFFLINE');
    expect(await errCode(c1, 2)).toBe('AGENT_OFFLINE');
    expect(await errCode(c2, 1)).toBe('AGENT_OFFLINE');
    // 每个流恰好一个，已结束的流 3 不收
    await Promise.all([c1.expectNoStream(() => true, 300), c2.expectNoStream(() => true, 300)]);
  });

  test('中转端被同一台中转端的新连接替换：旧连接上的流收到 ERROR AGENT_OFFLINE，新连接发这个流的帧到不了', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);

    const A2 = await gw.connectAgent('agent-a');
    await A.closed;
    const err = await a.nextStream(sid(1));
    expect(err.op).toBe('error');
    const parsed = parseStreamErrorPayload((err as { payload: Uint8Array }).payload);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.error.code).toBe('AGENT_OFFLINE');

    await openStream(a, A2, 'fs.download', 2);
    A2.sendStream({ ...dataFrame(1, 'stale'), cid });
    A2.sendStream({ ...dataFrame(2, 'sentinel'), cid });
    await a.nextStream(sf('data', 2));
    await a.expectNoStream(sid(1), 200);
  });
});

describe('stream-channel / 流帧是二进制消息 / 管理端和中转端之间的帧带 cid', () => {
  test('使用端在已打开的上传流上发 DATA：中转端收到的帧带这条连接的 cid，流 ID 和载荷不变', async () => {
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
    });
    const A = await gw.connectAgent('agent-a');
    const c1 = await gw.connectClient('c1');
    const c2 = await gw.connectClient('c2');
    const cid1 = await openStream(c1, A, 'fs.upload', 7);
    const cid2 = await openStream(c2, A, 'fs.upload', 7);
    expect(cid1).not.toBe(cid2);

    const payload = Uint8Array.from([0, 1, 2, 250, 251, 252, 0x41, 0x42]);
    c1.sendStream({ op: 'data', streamId: 7, data: payload });
    const raw = await A.next((f) => Buffer.isBuffer(f));
    // 逐字节核对：就是带 cid1 的同一帧
    expect(Buffer.from(raw)).toEqual(Buffer.from(encodeStreamFrame({ op: 'data', streamId: 7, data: payload }, cid1)));
    const decoded = A.decodeStream(raw)!;
    expect(decoded).toMatchObject({ op: 'data', streamId: 7, cid: cid1 });
    expect(Array.from((decoded as { data: Uint8Array }).data)).toEqual(Array.from(payload));

    c2.sendStream({ op: 'data', streamId: 7, data: payload });
    expect((await A.nextStream(sf('data', 7))).cid).toBe(cid2);
  });

  test('中转端发给使用端的帧去掉 cid，使用端收到的是不带 cid 的格式，流 ID 和载荷不变', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 7);

    const payload = Uint8Array.from([9, 8, 7, 0, 255]);
    A.sendStream({ op: 'data', streamId: 7, data: payload, cid });
    const raw = await a.next((f) => Buffer.isBuffer(f));
    expect(Buffer.from(raw)).toEqual(Buffer.from(encodeStreamFrame({ op: 'data', streamId: 7, data: payload })));

    const end = streamEndFrame(7, { bytes: 5 });
    A.sendStream({ ...end, cid });
    const rawEnd = await a.next((f) => Buffer.isBuffer(f));
    expect(Buffer.from(rawEnd)).toEqual(Buffer.from(encodeStreamFrame(end)));
    const parsed = parseStreamEndPayload((a.decodeStream(rawEnd) as { payload: Uint8Array }).payload);
    expect(parsed).toEqual({ ok: true, value: { bytes: 5 } });
  });
});

describe('stream-channel / 操作码和载荷 / 格式不对的流帧（管理端这一侧）', () => {
  test('使用端发来各种不合格的二进制消息：都被丢弃、各记一条 frame_dropped，连接保持，另一个流照常收发', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.upload', 1);
    await openStream(a, A, 'fs.upload', 2);
    const { data, credit, cancel, end } = STREAM_OPCODES;

    const bad: Array<[string, Uint8Array]> = [
      ['太短', Uint8Array.from([1, data, 0])],
      ['版本是 2', rawClientFrame(2, data, 1, enc('x'))],
      ['版本是 0', rawClientFrame(0, data, 1, enc('x'))],
      ['操作码 0', rawClientFrame(1, 0, 1, enc('x'))],
      ['操作码 7', rawClientFrame(1, 7, 1, enc('x'))],
      ['流 ID 为 0', rawClientFrame(1, data, 0, enc('x'))],
      ['DATA 载荷为空', rawClientFrame(1, data, 1)],
      ['DATA 载荷 65537 字节', rawClientFrame(1, data, 1, new Uint8Array(65537))],
      ['CREDIT 载荷 3 字节', rawClientFrame(1, credit, 1, Uint8Array.from([0, 0, 1]))],
      ['CREDIT 值为 0', rawClientFrame(1, credit, 1, Uint8Array.from([0, 0, 0, 0]))],
      ['CREDIT 值超过 524288', rawClientFrame(1, credit, 1, Uint8Array.from([0, 8, 0, 1]))],
      ['END 载荷超过 1024 字节', rawClientFrame(1, end, 1, new Uint8Array(1025).fill(0x20))],
      ['CANCEL 带载荷', rawClientFrame(1, cancel, 1, enc('x'))],
      ['CANCEL 带了 cid 字段', rawClientFrame(1, cancel, 1, cidField(cid))],
    ];
    const before = droppedCount(gw, '/client');
    for (const [, bytes] of bad) a.sendRaw(bytes, { binary: true });

    // 对照：同一连接上的另一个流照常收发
    a.sendStream(dataFrame(2, 'sentinel'));
    const d = await A.nextStream(sf('data', 2));
    expect(d.cid).toBe(cid);
    A.sendStream({ op: 'credit', streamId: 2, credit: 8, cid });
    expect(await a.nextStream(sf('credit', 2))).toMatchObject({ credit: 8 });

    // 不合格的都没到中转端（中转端收到的二进制消息里没有流 1 的帧，也没有解不开的）
    await A.expectNoStream(sid(1), 100);
    await A.expectNoFrame((f) => Buffer.isBuffer(f) && A.decodeStream(f) === undefined, 100);
    expect(a.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
    expect(droppedCount(gw, '/client') - before).toBe(bad.length);
    // 流 1 本身也没坏
    a.sendStream(dataFrame(1, 'stream-1-ok'));
    expect((await A.nextStream(sf('data', 1))).cid).toBe(cid);
  });

  test('中转端发来各种不合格的二进制消息：都被丢弃、各记一条 frame_dropped，连接保持，另一个流照常收发', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);
    await openStream(a, A, 'fs.download', 2);
    const { data, error, end } = STREAM_OPCODES;
    const goodCid = cidField(cid);

    const longCid = 'c'.repeat(129);
    const bad: Array<[string, Uint8Array]> = [
      ['太短', Uint8Array.from([1, data, 0, 0])],
      ['缺少 cid（使用端格式）', encodeStreamFrame({ op: 'end', streamId: 1, payload: new Uint8Array(0) })],
      ['cid 长度为 0', rawAgentFrame(1, data, 1, Uint8Array.from([0]), enc('x'))],
      ['cid 长度超出消息末尾', rawAgentFrame(1, end, 1, Uint8Array.from([50, 0x61, 0x62]))],
      ['cid 长度 129', rawAgentFrame(1, data, 1, Uint8Array.from([129, ...enc(longCid)]), enc('x'))],
      ['cid 首字符是 -', rawAgentFrame(1, data, 1, cidField(`-${cid}`.slice(0, 128)), enc('x'))],
      ['cid 含空格', rawAgentFrame(1, data, 1, Uint8Array.from([3, 0x61, 0x20, 0x62]), enc('x'))],
      ['cid 含非 ASCII 字节', rawAgentFrame(1, data, 1, Uint8Array.from([2, 0x61, 0xc3]), enc('x'))],
      ['版本是 2', rawAgentFrame(2, data, 1, goodCid, enc('x'))],
      ['操作码 0', rawAgentFrame(1, 0, 1, goodCid, enc('x'))],
      ['操作码 9', rawAgentFrame(1, 9, 1, goodCid, enc('x'))],
      ['流 ID 为 0', rawAgentFrame(1, data, 0, goodCid, enc('x'))],
      ['DATA 载荷为空', rawAgentFrame(1, data, 1, goodCid)],
      ['DATA 载荷 65537 字节', rawAgentFrame(1, data, 1, goodCid, new Uint8Array(65537))],
      ['ERROR 载荷为空', rawAgentFrame(1, error, 1, goodCid)],
      ['END 载荷超过 1024 字节', rawAgentFrame(1, end, 1, goodCid, new Uint8Array(1025).fill(0x20))],
    ];
    const before = droppedCount(gw, '/agent');
    for (const [, bytes] of bad) A.sendRaw(bytes, { binary: true });

    // 对照：同一连接上的另一个流照常收发
    A.sendStream({ ...dataFrame(2, 'sentinel'), cid });
    expect(text(((await a.nextStream(sf('data', 2))) as { data: Uint8Array }).data)).toBe('sentinel');
    a.sendStream({ op: 'credit', streamId: 2, credit: 9 });
    expect(await A.nextStream(sf('credit', 2))).toMatchObject({ credit: 9, cid });

    await a.expectNoStream(sid(1), 100);
    await a.expectNoFrame((f) => Buffer.isBuffer(f) && a.decodeStream(f) === undefined, 100);
    expect(a.isOpen).toBe(true);
    expect(A.isOpen).toBe(true);
    expect(droppedCount(gw, '/agent') - before).toBe(bad.length);
    // 流 1 本身也没坏（不合格的 END 没有把它注销）
    A.sendStream({ ...dataFrame(1, 'stream-1-ok'), cid });
    expect(text(((await a.nextStream(sf('data', 1))) as { data: Uint8Array }).data)).toBe('stream-1-ok');
  });
});

describe('设计决策 4 / 管理端：使用端断开后注销它的流', () => {
  test('使用端断开后，中转端再发这个流的帧不转发给任何连接（包括同一使用端的新连接上同 ID 的流）', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const oldCid = await openStream(a, A, 'fs.download', 1);

    await a.close();
    // 管理端处理完断开的标志：中转端收到这个 cid 的 client_gone
    await A.next((f) => typeof f === 'object' && !Buffer.isBuffer(f) && f.ch === 'ctl' && f.type === 'client_gone' && f.cid === oldCid);

    const a2 = await gw.connectClient('client-agent-a');
    const newCid = await openStream(a2, A, 'fs.download', 1);
    expect(newCid).not.toBe(oldCid);

    A.sendStream({ ...dataFrame(1, 'to-old-conn'), cid: oldCid });
    A.sendStream({ ...streamEndFrame(1, { bytes: 3 }), cid: oldCid });
    A.sendStream({ ...dataFrame(1, 'to-new-conn'), cid: newCid });
    const f = await a2.nextStream(sid(1));
    expect(f.op).toBe('data');
    expect(text((f as { data: Uint8Array }).data)).toBe('to-new-conn');
    await a2.expectNoStream(() => true, 200);
  });
});

describe('设计决策 4 / 管理端：未登记的流的帧悄悄丢弃，不写 frame_dropped', () => {
  test('两个方向上未登记的流的帧被丢弃时，不写 frame_dropped 日志', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.download', 1);
    await openStream(a, A, 'fs.upload', 2);
    // 让流 1 结束，之后它的帧也属于未登记
    A.sendStream({ ...streamEndFrame(1, { bytes: 0 }), cid });
    await a.nextStream(sf('end', 1));
    const mark = gw.logLines.length;

    // 使用端：从没打开的流、已结束的流
    a.sendStream(dataFrame(50, 'x'));
    a.sendStream({ op: 'credit', streamId: 1, credit: 100 });
    a.sendStream({ op: 'cancel', streamId: 1 });
    // 中转端：没登记的流 ID、已结束的流、不存在的 cid
    A.sendStream({ ...dataFrame(51, 'x'), cid });
    A.sendStream({ ...dataFrame(1, 'late'), cid });
    A.sendStream({ ...streamErrorFrame(1, { code: 'INTERNAL', message: 'late' }), cid });
    A.sendStream({ ...dataFrame(2, 'x'), cid: 'no-such-cid' });

    // 对照：两个方向排在后面的合法帧都到了
    a.sendStream(dataFrame(2, 'c-sentinel'));
    A.sendStream({ op: 'credit', streamId: 2, credit: 1, cid });
    await A.nextStream(sf('data', 2));
    await a.nextStream(sf('credit', 2));
    await A.expectNoStream((f) => f.streamId !== 2, 100);
    await a.expectNoStream(() => true, 100);

    const newLogs = gw.logLines.slice(mark).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(newLogs.filter((e) => e.event === 'frame_dropped')).toEqual([]);
  });
});

describe('设计决策 4 / 管理端：日志里不出现流的载荷', () => {
  test('合法转发的、被丢弃的、格式不合格的流帧，载荷都不进日志', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await openStream(a, A, 'fs.upload', 1);
    await openStream(a, A, 'fs.download', 2);

    const marker = 'DeepSeaStreamMarker7f3aQZ';
    const m = enc(marker);
    // 合法转发
    a.sendStream({ op: 'data', streamId: 1, data: m });
    A.sendStream({ op: 'data', streamId: 2, data: m, cid });
    // 未登记、方向不对
    a.sendStream({ op: 'data', streamId: 60, data: m });
    a.sendStream({ op: 'data_stderr', streamId: 1, data: m });
    a.sendStream({ op: 'error', streamId: 1, payload: enc(JSON.stringify({ code: 'INTERNAL', message: marker })) });
    A.sendStream({ op: 'data', streamId: 61, data: m, cid });
    // 格式不合格
    a.sendRaw(rawClientFrame(1, STREAM_OPCODES.cancel, 1, m), { binary: true });
    a.sendRaw(rawClientFrame(3, STREAM_OPCODES.data, 1, m), { binary: true });
    A.sendRaw(rawAgentFrame(1, 8, 2, cidField(cid), m), { binary: true });
    A.sendRaw(rawAgentFrame(1, STREAM_OPCODES.data, 2, Uint8Array.from([0]), m), { binary: true });
    // END、ERROR 的载荷里带特征串（合法转发并结束）
    A.sendStream({ op: 'end', streamId: 2, payload: enc(JSON.stringify({ bytes: 1, note: marker })), cid });
    A.sendStream({ op: 'error', streamId: 1, payload: enc(JSON.stringify({ code: 'INTERNAL', message: marker })), cid });

    // 前提：合法的确实转发了
    expect(text(((await A.nextStream(sf('data', 1))) as { data: Uint8Array }).data)).toBe(marker);
    expect(text(((await a.nextStream(sf('data', 2))) as { data: Uint8Array }).data)).toBe(marker);
    await a.nextStream(sf('end', 2));
    await a.nextStream(sf('error', 1));
    // 前提：格式不合格的确实记了日志（日志是在处理这些帧时写的）
    expect(droppedCount(gw)).toBeGreaterThanOrEqual(4);

    const all = gw.logLines.join('\n');
    expect(all).not.toContain(marker);
    expect(all).not.toContain(Buffer.from(marker).toString('hex'));
    expect(all).not.toContain(Buffer.from(marker).toString('base64').slice(0, 20));
  });
});
