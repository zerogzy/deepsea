// 场景测试：下载中使用端断线
// 依据：stream-channel 规格「连接断开时流结束」/「使用端断线」（下载以连接断开的原因失败；重连后使用端收不到
// 这个流的帧；流不随重连恢复）；design.md 决策 4（使用端：连接断开时未结束的流以 ClientError('disconnected') 失败）。
//
// 做法：真实网关；使用端经 test-kit 的 TCP 代理连网关，proxy.dropAll() 切断使用端这条连接（中转端直连，不受影响）；
// client-core 自动重连。重连后模拟中转端对旧流 ID 发帧（分别带旧 cid 和新 cid），再开一个新下载：
// 新下载只收到新数据，旧下载的 Readable 不再收到数据，也没有未处理的错误。
//
// 说明：带旧 cid 的帧、以及新连接上未登记的流 ID 的帧，管理端会先丢掉（design.md 决策 4）；
// 只有新下载恰好分到和旧流相同的 ID 时，这些"旧流 ID"的帧才会到达使用端，此时它们只能属于新流。
import { afterEach, describe, expect, test } from 'vitest';
import { streamEndFrame } from '@deepsea/protocol';
import { ClientError } from '../../../src/client.ts';
import {
  collect,
  enc,
  expectCallWorks,
  isCtl,
  openDownload,
  runCleanups,
  sleep,
  startGatewayEnv,
  waitUntil,
} from './helpers.ts';

afterEach(runCleanups);

describe('stream-channel / 连接断开时流结束 / 使用端断线', () => {
  test('下载进行中断线：以 ClientError(disconnected) 失败；重连后旧流 ID 的帧不交给任何人；新下载只收到新数据', async () => {
    const env = await startGatewayEnv();
    const old = await openDownload(env, '/tmp/deepsea-test-dl-drop-old', 20);
    const oldGot = collect(old.handle.data);
    env.agent.sendStream({ op: 'data', streamId: old.streamId, data: enc('0123456789'), cid: old.cid });
    await waitUntil(() => oldGot.bytes() === 10, 'data before disconnect');

    env.proxy.dropAll();
    const r = await old.result;
    expect(r.ok).toBe(false);
    const err = (r as { ok: false; error: unknown }).error;
    expect(err).toBeInstanceOf(ClientError);
    expect(err).toMatchObject({ kind: 'disconnected' });

    // 管理端处理完断开（中转端收到旧 cid 的 client_gone），使用端自动重连
    await env.agent.next((f) => isCtl('client_gone')(f) && f.cid === old.cid);
    await waitUntil(
      () => env.client.connected && env.statuses.some((s) => s.type === 'connected' && s.reconnect),
      'reconnect',
    );

    // 中转端对旧流继续发帧（带旧 cid）
    env.agent.sendStream({ op: 'data', streamId: old.streamId, data: enc('stale-old-cid'), cid: old.cid });
    env.agent.sendStream({ ...streamEndFrame(old.streamId, { bytes: 23 }), cid: old.cid });

    const fresh = await openDownload(env, '/tmp/deepsea-test-dl-drop-new', 5);
    const freshGot = collect(fresh.handle.data);
    if (fresh.streamId !== old.streamId) {
      // 新连接上对旧流 ID 发帧（没有登记，管理端丢掉）
      env.agent.sendStream({ op: 'data', streamId: old.streamId, data: enc('stale-new-cid'), cid: fresh.cid });
    }
    env.agent.sendStream({ op: 'data', streamId: fresh.streamId, data: enc('fresh'), cid: fresh.cid });
    env.agent.sendStream({ ...streamEndFrame(fresh.streamId, { bytes: 5 }), cid: fresh.cid });

    expect(await fresh.result).toEqual({ ok: true, value: { bytes: 5 } });
    expect(freshGot.buffer().toString('utf8')).toBe('fresh');
    await sleep(100);
    // 旧下载的 Readable 没有再收到数据
    expect(oldGot.buffer().toString('utf8')).toBe('0123456789');
    // 连接照常可用
    await expectCallWorks(env);
  });
});
