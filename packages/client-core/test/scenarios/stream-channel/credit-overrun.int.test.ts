// 场景测试：中转端超出额度
// 依据：stream-channel 规格「超出额度只结束这一个流」/「中转端超出额度」；design.md 决策 3（接收方：收到的总数 >
// 窗口 + 已补总数，判违规）、决策 4（使用端：中转端违规时发 CANCEL，以 ClientError('bad_response') 失败）。
//
// 做法：真实网关；使用端打开下载后不读 Readable（不补额度），模拟中转端发合计超过 512 KiB 的 DATA。
// 流没有结束，管理端还登记着它，所以使用端的 CANCEL 能经网关到达中转端。
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_WINDOW_BYTES, streamEndFrame } from '@deepsea/protocol';
import { ClientError } from '../../../src/client.ts';
import {
  agentSendData,
  collect,
  enc,
  expectCallWorks,
  ignoreErrors,
  openDownload,
  pattern,
  runCleanups,
  sf,
  startGatewayEnv,
} from './helpers.ts';

afterEach(runCleanups);

describe('stream-channel / 超出额度只结束这一个流 / 中转端超出额度', () => {
  test('没补过额度却收到超过 512 KiB 的数据：对这个流发 CANCEL，result 以 bad_response 失败，连接保持', async () => {
    const env = await startGatewayEnv();
    const { handle, streamId, cid, result } = await openDownload(env, '/tmp/deepsea-test-dl-overrun', STREAM_WINDOW_BYTES + 1);
    ignoreErrors(handle.data); // 不读，所以不补额度

    agentSendData(env.agent, cid, streamId, pattern(STREAM_WINDOW_BYTES + 1, 5));

    const cancel = await env.agent.nextStream(sf('cancel', streamId, cid));
    expect(cancel).toMatchObject({ op: 'cancel', streamId, cid });
    const r = await result;
    expect(r.ok).toBe(false);
    const err = (r as { ok: false; error: unknown }).error;
    expect(err).toBeInstanceOf(ClientError);
    expect(err).toMatchObject({ kind: 'bad_response' });

    // 使用端没有补过额度（前提：确实是"没补过额度"的情形）
    expect(env.agent.frames.some((f) => env.agent.decodeStream(f)?.op === 'credit')).toBe(false);
    // 连接保持，照常能用
    expect(env.statuses.some((s) => s.type === 'disconnected')).toBe(false);
    await expectCallWorks(env);
  });

  test('同一连接上的另一个下载不受影响', async () => {
    const env = await startGatewayEnv();
    const bad = await openDownload(env, '/tmp/deepsea-test-dl-overrun-a', STREAM_WINDOW_BYTES + 1);
    ignoreErrors(bad.handle.data);
    const good = await openDownload(env, '/tmp/deepsea-test-dl-overrun-b', 5);
    expect(good.streamId).not.toBe(bad.streamId);
    const got = collect(good.handle.data);

    agentSendData(env.agent, bad.cid, bad.streamId, pattern(STREAM_WINDOW_BYTES + 1, 9));
    await env.agent.nextStream(sf('cancel', bad.streamId, bad.cid));
    expect((await bad.result).ok).toBe(false);

    env.agent.sendStream({ op: 'data', streamId: good.streamId, data: enc('hello'), cid: good.cid });
    env.agent.sendStream({ ...streamEndFrame(good.streamId, { bytes: 5 }), cid: good.cid });
    expect(await good.result).toEqual({ ok: true, value: { bytes: 5 } });
    expect(got.buffer().toString('utf8')).toBe('hello');
    // 好的那个流没有被取消
    await env.agent.expectNoStream(sf('cancel', good.streamId), 100);
  });
});
