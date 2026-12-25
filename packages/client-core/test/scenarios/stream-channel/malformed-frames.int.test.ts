// 场景测试：格式不对的流帧（使用端这一侧）
// 依据：stream-channel 规格「操作码和载荷」/「格式不对的流帧」（这条消息被丢弃，不执行任何动作，连接保持；
// 同一连接上的其他流照常收发）；client.ts 文件头（不合格的二进制消息丢弃，连接保持）。
//
// 两层：
// - 经真实网关：模拟中转端发格式不对的流帧，管理端先把它们丢掉，到不了使用端。这一层测到的是端到端的结果：
//   这个流和同一连接上的另一个流照常收发，连接保持。
// - 经假管理端：把格式不对的二进制消息直接发到使用端，测使用端自己的丢弃。
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_MAX_DATA_BYTES, STREAM_OPCODES, decodeStreamFrame, encodeStreamFrame, streamEndFrame } from '@deepsea/protocol';
import {
  collect,
  enc,
  expectCallWorks,
  fakeManagerClient,
  fakeOpenDownload,
  fakeReply,
  openDownload,
  rawAgentFrame,
  rawClientFrame,
  runCleanups,
  sleep,
  startFakeManager,
  startGatewayEnv,
  waitUntil,
} from './helpers.ts';

afterEach(runCleanups);

const { data: DATA, data_stderr: DATA_STDERR, credit: CREDIT, end: END, error: ERROR, cancel: CANCEL } = STREAM_OPCODES;
const u32 = (v: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v >>> 0);
  return b;
};

/** "使用端⇄管理端"格式下不合格的二进制消息（都指向流 streamId）。 */
function badClientMessages(streamId: number): Array<[string, Uint8Array]> {
  return [
    ['空的二进制消息', new Uint8Array(0)],
    ['帧头不足 6 字节', Uint8Array.from([1, DATA, 0, 0, 0])],
    ['版本 2', rawClientFrame(2, DATA, streamId, enc('v2'))],
    ['版本 0', rawClientFrame(0, DATA, streamId, enc('v0'))],
    ['操作码 0', rawClientFrame(1, 0, streamId, enc('o0'))],
    ['操作码 7', rawClientFrame(1, 7, streamId, enc('o7'))],
    ['操作码 255', rawClientFrame(1, 255, streamId, enc('of'))],
    ['流 ID 为 0', rawClientFrame(1, DATA, 0, enc('id0'))],
    ['DATA 载荷为空', rawClientFrame(1, DATA, streamId)],
    ['DATA 载荷 65537 字节', rawClientFrame(1, DATA, streamId, new Uint8Array(STREAM_MAX_DATA_BYTES + 1).fill(0x41))],
    ['DATA_STDERR 载荷为空', rawClientFrame(1, DATA_STDERR, streamId)],
    ['CREDIT 载荷 3 字节', rawClientFrame(1, CREDIT, streamId, Uint8Array.from([0, 0, 1]))],
    ['CREDIT 值为 0', rawClientFrame(1, CREDIT, streamId, u32(0))],
    ['CREDIT 值为 524289', rawClientFrame(1, CREDIT, streamId, u32(524289))],
    ['END 载荷 1025 字节', rawClientFrame(1, END, streamId, new Uint8Array(1025).fill(0x20))],
    ['ERROR 载荷为空', rawClientFrame(1, ERROR, streamId)],
    ['ERROR 载荷 1025 字节', rawClientFrame(1, ERROR, streamId, new Uint8Array(1025).fill(0x20))],
    ['CANCEL 带载荷', rawClientFrame(1, CANCEL, streamId, enc('x'))],
    ['带 cid 的"管理端⇄中转端"格式 END（按使用端格式读，载荷 1025 字节）', rawAgentFrame(1, END, streamId, 'c1', new Uint8Array(1022).fill(0x20))],
  ];
}

describe('stream-channel / 操作码和载荷 / 格式不对的流帧（使用端自己丢弃，经假管理端直接送达）', () => {
  test('格式不对的二进制消息逐条丢弃：这个流和另一个流照常收发，连接保持', async () => {
    const m = await startFakeManager();
    m.reply = fakeReply(2);
    const { client, statuses } = await fakeManagerClient(m);
    const a = await fakeOpenDownload(m, client, '/tmp/deepsea-test-dl-bad-a');
    const b = await fakeOpenDownload(m, client, '/tmp/deepsea-test-dl-bad-b');
    expect(b.streamId).not.toBe(a.streamId);
    const gotA = collect(a.handle.data);
    const gotB = collect(b.handle.data);

    const bad = badClientMessages(a.streamId);
    // 前提：这些消息确实不是合格的使用端流帧（用协议包的解码确认）
    for (const [name, bytes] of bad) expect(decodeStreamFrame(bytes, { withCid: false }).ok, name).toBe(false);

    for (const [, bytes] of bad) m.sendRaw(bytes);
    // 另一个流在不合格消息之间照常收发
    m.sendStream({ op: 'data', streamId: b.streamId, data: enc('ok') });
    for (const [, bytes] of bad) m.sendRaw(bytes);
    m.sendStream({ op: 'data', streamId: a.streamId, data: enc('ok') });
    m.sendStream(streamEndFrame(a.streamId, { bytes: 2 }));
    m.sendStream(streamEndFrame(b.streamId, { bytes: 2 }));

    expect(await a.result).toEqual({ ok: true, value: { bytes: 2 } });
    expect(await b.result).toEqual({ ok: true, value: { bytes: 2 } });
    expect(gotA.buffer().toString('utf8')).toBe('ok');
    expect(gotB.buffer().toString('utf8')).toBe('ok');

    // 不执行任何动作：使用端没有为此发 CANCEL（也没发别的流帧）
    await sleep(50);
    expect(m.streams[0]!.filter((f) => f?.op === 'cancel')).toEqual([]);
    // 连接保持：没有断开、没有重连，照常能 call
    expect(statuses.some((s) => s.type === 'disconnected')).toBe(false);
    expect(m.conns).toHaveLength(1);
    await expect(client.call('session.list', {})).resolves.toEqual({ sessions: [] });
  });
});

describe('stream-channel / 操作码和载荷 / 格式不对的流帧（经网关：管理端先丢弃，测端到端结果）', () => {
  test('中转端发格式不对的流帧：这个流和同一连接上的另一个流照常收发，使用端连接保持', async () => {
    const env = await startGatewayEnv();
    const a = await openDownload(env, '/tmp/deepsea-test-dl-gwbad-a', 2);
    const b = await openDownload(env, '/tmp/deepsea-test-dl-gwbad-b', 2);
    expect(b.streamId).not.toBe(a.streamId);
    const gotA = collect(a.handle.data);
    const gotB = collect(b.handle.data);
    const cid = a.cid;

    const bad: Uint8Array[] = [
      rawAgentFrame(2, DATA, a.streamId, cid, enc('v2')),
      rawAgentFrame(1, 7, a.streamId, cid, enc('o7')),
      rawAgentFrame(1, DATA, 0, cid, enc('id0')),
      rawAgentFrame(1, DATA, a.streamId, cid),
      rawAgentFrame(1, END, a.streamId, cid, new Uint8Array(1025).fill(0x20)),
      rawAgentFrame(1, DATA, a.streamId, 'bad cid!', enc('cid')),
      encodeStreamFrame({ op: 'end', streamId: a.streamId, payload: enc('{"bytes":0}') }), // 缺 cid
    ];
    for (const bytes of bad) env.agent.sendRaw(bytes, { binary: true });
    env.agent.sendStream({ op: 'data', streamId: b.streamId, data: enc('ok'), cid });
    env.agent.sendStream({ op: 'data', streamId: a.streamId, data: enc('ok'), cid });
    env.agent.sendStream({ ...streamEndFrame(a.streamId, { bytes: 2 }), cid });
    env.agent.sendStream({ ...streamEndFrame(b.streamId, { bytes: 2 }), cid });

    expect(await a.result).toEqual({ ok: true, value: { bytes: 2 } });
    expect(await b.result).toEqual({ ok: true, value: { bytes: 2 } });
    expect(gotA.buffer().toString('utf8')).toBe('ok');
    expect(gotB.buffer().toString('utf8')).toBe('ok');
    await waitUntil(() => env.gw.logs().some((e) => e.event === 'frame_dropped'), 'manager dropped the bad frames');
    expect(env.statuses.some((s) => s.type === 'disconnected')).toBe(false);
    await expectCallWorks(env);
  });
});
