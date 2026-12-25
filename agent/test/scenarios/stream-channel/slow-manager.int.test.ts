// 场景测试：stream-channel / 中转端发流数据时看自己的发送积压 / 管理端读得慢时下载照常完成（宿主机也跑）。
// 依据：specs/stream-channel/spec.md「中转端发流数据时看自己的发送积压」；design.md 决策 4、8、15。
//
// 让管理端读得慢：把 test-kit 网关对中转端连接的接收限速调低。字节的突发量不能低于 MAX_FRAME_BYTES（16 MiB，配置校验），
// 比 8 个 1 MiB 的下载加起来还多，光调字节限速不会生效；所以同时把帧数限到每秒 16 帧、突发 16 帧：
// 数据帧最多 64 KiB，合计约每秒 1 MiB。先断言限速确实触发过（管理端日志 agent_paused），再断言结果。
// 这里不断言积压的变化（Windows 内核一次收下整个 send，看不到积压），只断言结果。
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { MAX_FRAME_BYTES, MAX_STREAMS_PER_CONNECTION, STREAM_MAX_DATA_BYTES } from '@deepsea/protocol';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups } from '../session-helpers.ts';
import { sendFsRpc, setupFiles } from '../file-helpers.ts';
import { expectEnd, readStream } from '../stream-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const MiB = 1024 * 1024;
const FRAMES_PER_SEC = MiB / STREAM_MAX_DATA_BYTES; // 16

describe('stream-channel / 中转端发流数据时看自己的发送积压', () => {
  test('stream-channel / 中转端发流数据时看自己的发送积压 / 管理端读得慢时下载照常完成：接收限速约每秒 1 MiB，同时下载 8 个 1 MiB 文件，都完整完成、内容一致，连接没断', async () => {
    expect(MAX_STREAMS_PER_CONNECTION).toBe(8);
    const { gw, agent, client, home } = await setupFiles(cleanups, {
      limits: { agent: { bytesPerSec: MiB, bytesBurst: MAX_FRAME_BYTES, framesPerSec: FRAMES_PER_SEC, framesBurst: FRAMES_PER_SEC } },
    });
    const onlineBefore = gw.logs().filter((e) => e.event === 'agent_online').length;
    expect(onlineBefore).toBe(1);

    const files = Array.from({ length: 8 }, (_, i) => {
      const p = path.join(home, `f${i + 1}.bin`);
      const content = randomBytes(MiB);
      writeFileSync(p, content);
      return { streamId: i + 1, path: p, content };
    });
    const ids = files.map((f) => sendFsRpc(client, 'fs.download', { streamId: f.streamId, path: f.path }));
    for (const id of ids) {
      const res = await client.next(isResponse(id), 20_000);
      expect(res.error, `打开失败：${JSON.stringify(res.error)}`).toBeUndefined();
      expect(res.result.size).toBe(MiB);
    }
    const outcomes = await Promise.all(files.map((f) => readStream(client, f.streamId, { credit: true, frameTimeoutMs: 20_000 })));

    // 前提：管理端对中转端的限速确实触发过
    expect(gw.logs().some((e) => e.event === 'agent_paused' && e.agentId === 'agent-a')).toBe(true);

    for (const [i, o] of outcomes.entries()) {
      expect(expectEnd(o)).toEqual({ bytes: MiB });
      expect(o.stdout.equals(files[i]!.content)).toBe(true);
    }
    // 期间中转端和管理端的连接没有断开
    expect(gw.logs().some((e) => e.event === 'agent_offline')).toBe(false);
    expect(gw.logs().filter((e) => e.event === 'agent_online').length).toBe(onlineBefore);
    expect(agent.agent.connection.connected).toBe(true);
    expect(client.isOpen).toBe(true);
  }, 90_000);
});
