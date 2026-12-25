// 场景测试：下载流的结束帧载荷不合格
// 依据：stream-channel 规格「操作码和载荷」/「结束帧的载荷不合格」；design.md 决策 4（使用端：终止帧的载荷不合格，
// 发 CANCEL，以 ClientError('bad_response') 失败）；streams.ts 文件头的约定（END 的载荷用 parseStreamEnd 按方法校验）。
//
// 两层：
// - 经真实网关：result 以 ClientError('bad_response') 失败，不当作成功；连接保持。
//   这里断言不了 CANCEL 到达中转端：中转端发了 END，管理端就注销了这个流（design.md 决策 4），之后使用端发的
//   CANCEL 在管理端被悄悄丢弃。
// - 经假管理端：直接看使用端发出的帧，断言它对这个流发了 CANCEL。
import { afterEach, describe, expect, test } from 'vitest';
import { ClientError } from '../../../src/client.ts';
import {
  agentSendData,
  agentSendEndRaw,
  collect,
  enc,
  expectCallWorks,
  fakeManagerClient,
  fakeOpenDownload,
  fakeReply,
  openDownload,
  runCleanups,
  startFakeManager,
  startGatewayEnv,
  waitUntil,
} from './helpers.ts';

afterEach(runCleanups);

/** 不是 {"bytes":<非负整数>} 的 END 载荷。 */
const BAD_END_PAYLOADS: Array<[string, Uint8Array]> = [
  ['{"bytes":-1}', enc('{"bytes":-1}')],
  ['{"x":1}', enc('{"x":1}')],
  ['空载荷', new Uint8Array(0)],
  ['不是 JSON', enc('not json')],
  ['{"bytes":1.5}', enc('{"bytes":1.5}')],
  ['{"bytes":"3"}', enc('{"bytes":"3"}')],
  ['JSON 数组 [3]', enc('[3]')],
  ['不是 UTF-8', Uint8Array.from([0x7b, 0xff, 0xfe, 0x7d])],
];

describe('stream-channel / 操作码和载荷 / 结束帧的载荷不合格（经网关）', () => {
  test.each(BAD_END_PAYLOADS)('END 载荷为 %s：result 以 ClientError(bad_response) 失败，连接保持', async (_name, payload) => {
    const env = await startGatewayEnv();
    const { handle, streamId, cid, result } = await openDownload(env, '/tmp/deepsea-test-dl-badend', 3);
    const got = collect(handle.data);
    agentSendData(env.agent, cid, streamId, enc('abc'));
    await waitUntil(() => got.bytes() === 3, 'data');
    agentSendEndRaw(env.agent, cid, streamId, payload);

    const r = await result;
    expect(r.ok).toBe(false);
    const err = (r as { ok: false; error: unknown }).error;
    expect(err).toBeInstanceOf(ClientError);
    expect(err).toMatchObject({ kind: 'bad_response' });

    // 连接保持，照常能用
    expect(env.statuses.some((s) => s.type === 'disconnected')).toBe(false);
    await expectCallWorks(env);
  });

  test('对照：END 载荷为 {"bytes":3} 时 result 成功', async () => {
    const env = await startGatewayEnv();
    const { handle, streamId, cid, result } = await openDownload(env, '/tmp/deepsea-test-dl-goodend', 3);
    collect(handle.data);
    agentSendData(env.agent, cid, streamId, enc('abc'));
    agentSendEndRaw(env.agent, cid, streamId, enc('{"bytes":3}'));
    expect(await result).toEqual({ ok: true, value: { bytes: 3 } });
  });
});

describe('stream-channel / 操作码和载荷 / 结束帧的载荷不合格（经假管理端，看使用端发出的帧）', () => {
  test.each(BAD_END_PAYLOADS)('END 载荷为 %s：使用端对这个流发 CANCEL，result 以 bad_response 失败', async (_name, payload) => {
    const m = await startFakeManager();
    m.reply = fakeReply(3);
    const { client, statuses } = await fakeManagerClient(m);
    const { handle, streamId, result } = await fakeOpenDownload(m, client, '/tmp/deepsea-test-dl-badend');
    collect(handle.data);
    m.sendStream({ op: 'data', streamId, data: enc('abc') });
    m.sendStream({ op: 'end', streamId, payload });

    const r = await result;
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: unknown }).error).toMatchObject({ kind: 'bad_response' });
    await waitUntil(() => m.streams[0]!.some((f) => f?.op === 'cancel' && f.streamId === streamId), 'CANCEL from client');
    expect(statuses.some((s) => s.type === 'disconnected')).toBe(false);
    expect(m.conns).toHaveLength(1);
  });
});
