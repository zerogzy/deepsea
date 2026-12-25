// 场景测试：使用端收下载流的数据
// 依据：stream-channel 规格「流帧是二进制消息」/「合法的数据帧」；「按额度发送」（接收方消费数据后补额度，
// 补回的总量不超过已收到的字节数）；streams.ts 文件头的约定（数据被读走后补额度，攒满 STREAM_CREDIT_BATCH_BYTES 补一次）。
//
// 做法：真实的 test-kit 网关；中转端用测试连接模拟，读打开请求、回结果、发流帧；使用端是 client-core。
import { afterEach, describe, expect, test } from 'vitest';
import { STREAM_CREDIT_BATCH_BYTES, STREAM_WINDOW_BYTES, streamEndFrame } from '@deepsea/protocol';
import {
  agentSendData,
  collect,
  ignoreErrors,
  openDownload,
  pattern,
  runCleanups,
  sf,
  startGatewayEnv,
  sleep,
  waitUntil,
} from './helpers.ts';
import type { TestConnection } from '../../../../test-kit/src/index.ts';

/** 中转端到目前为止在这个流上收到的额度合计。 */
function creditedOn(agent: TestConnection, streamId: number): number {
  let n = 0;
  for (const raw of agent.frames) {
    const f = agent.decodeStream(raw);
    if (f?.op === 'credit' && f.streamId === streamId) n += f.credit;
  }
  return n;
}

afterEach(runCleanups);

describe('stream-channel / 流帧是二进制消息 / 合法的数据帧', () => {
  test('下载流上的 10 字节 DATA 按收到的顺序交给 Readable；后续数据、补额度、END 之后 result 为 {bytes}', async () => {
    const env = await startGatewayEnv();
    const total = 10 + STREAM_WINDOW_BYTES + 100 * 1024; // 超过一个窗口，必须等使用端补额度才能发完
    const content = pattern(total, 7);
    const { handle, streamId, cid, result } = await openDownload(env, '/tmp/deepsea-test-dl-valid', total);
    expect(handle.size).toBe(total);
    const got = collect(handle.data);

    // 第一帧：10 字节，原样、按顺序交出
    env.agent.sendStream({ op: 'data', streamId, data: content.subarray(0, 10), cid });
    await waitUntil(() => got.bytes() === 10, 'first 10 bytes');
    expect(got.buffer().equals(content.subarray(0, 10))).toBe(true);

    // 补满一个窗口（没收到 CREDIT 前中转端最多发这么多）
    agentSendData(env.agent, cid, streamId, content.subarray(10, STREAM_WINDOW_BYTES));
    let sent = STREAM_WINDOW_BYTES;
    let credited = 0;
    // 使用端读走数据后补额度；按额度把剩下的发完
    while (sent < total) {
      const c = await env.agent.nextStream(sf('credit', streamId, cid));
      credited += (c as { credit: number }).credit;
      expect(credited).toBeLessThanOrEqual(sent);
      const allowed = Math.min(total, STREAM_WINDOW_BYTES + credited);
      if (allowed > sent) {
        agentSendData(env.agent, cid, streamId, content.subarray(sent, allowed));
        sent = allowed;
      }
    }
    env.agent.sendStream({ ...streamEndFrame(streamId, { bytes: total }), cid });

    const r = await result;
    expect(r).toEqual({ ok: true, value: { bytes: total } });
    await waitUntil(() => got.ended(), 'readable end');
    expect(got.bytes()).toBe(total);
    expect(got.buffer().equals(content)).toBe(true);
    expect(got.errors).toEqual([]);
  });

  test('额度在数据被读走后才补：不读时收满一个窗口也不发 CREDIT、不判违规；开始读后收到 CREDIT，补回总量不超过收到的字节数', async () => {
    const env = await startGatewayEnv();
    const content = pattern(STREAM_WINDOW_BYTES, 3);
    const { handle, streamId, cid, result } = await openDownload(env, '/tmp/deepsea-test-dl-credit', STREAM_WINDOW_BYTES);
    ignoreErrors(handle.data);

    agentSendData(env.agent, cid, streamId, content);
    // 没有读：不补额度；正好一个窗口不算超出额度，不发 CANCEL
    await env.agent.expectNoStream((f) => f.streamId === streamId, 300);

    const got = collect(handle.data);
    const first = await env.agent.nextStream(sf('credit', streamId, cid));
    expect((first as { credit: number }).credit).toBeGreaterThan(0);
    await waitUntil(() => got.bytes() === STREAM_WINDOW_BYTES, 'all data read');
    // 攒满 STREAM_CREDIT_BATCH_BYTES 补一次：读完整个窗口（批量的整数倍）后，补回的总量正好是收到的字节数
    expect(STREAM_WINDOW_BYTES % STREAM_CREDIT_BATCH_BYTES).toBe(0);
    await waitUntil(() => creditedOn(env.agent, streamId) >= STREAM_WINDOW_BYTES, 'credit for the whole window');
    await sleep(100);
    expect(creditedOn(env.agent, streamId)).toBe(STREAM_WINDOW_BYTES);

    env.agent.sendStream({ ...streamEndFrame(streamId, { bytes: STREAM_WINDOW_BYTES }), cid });
    expect(await result).toEqual({ ok: true, value: { bytes: STREAM_WINDOW_BYTES } });
    expect(got.buffer().equals(content)).toBe(true);
  });
});
