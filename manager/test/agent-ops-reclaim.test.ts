// 回收时长下发的单元测试（p2-manager 任务 10.3，决策 7、15）：ReclaimPusher 用假的 requestAgent。
import { describe, expect, test } from 'vitest';
import { ReclaimPusher } from '../src/agent-ops/reclaim.ts';
import { createLogger } from '../src/log.ts';

type Call = { vmId: string; method: string; params: unknown; timeoutMs: number };

function setup(reply: (vmId: string) => unknown = () => ({ ok: true, result: {} })) {
  const lines: string[] = [];
  const calls: Call[] = [];
  let values = { idleMs: 300_000, unattendedMs: 86_400_000 };
  let online = ['vm-a', 'vm-b'];
  const pusher = new ReclaimPusher({ values: () => values, online: () => online, logger: createLogger((l) => lines.push(l)) });
  const request = (async (vmId: string, method: string, params: unknown, o: { timeoutMs: number }) => {
    calls.push({ vmId, method, params, timeoutMs: o.timeoutMs });
    return reply(vmId);
  }) as never;
  const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return {
    pusher,
    request,
    calls,
    logs,
    setValues: (v: typeof values) => (values = v),
    setOnline: (o: string[]) => (online = o),
  };
}

describe('ReclaimPusher', () => {
  test('没接上网关时什么都不发', async () => {
    const { pusher, calls } = setup();
    await pusher.pushTo('vm-a');
    await pusher.pushAll();
    expect(calls).toEqual([]);
  });

  test('pushTo 发 agent.setReclaim，值取当时的设置，等 10 秒', async () => {
    const { pusher, request, calls, setValues, logs } = setup();
    pusher.attach(request);
    await pusher.pushTo('vm-a');
    setValues({ idleMs: 0, unattendedMs: 5 });
    await pusher.pushTo('vm-a');
    expect(calls).toEqual([
      { vmId: 'vm-a', method: 'agent.setReclaim', params: { idleMs: 300_000, unattendedMs: 86_400_000 }, timeoutMs: 10_000 },
      { vmId: 'vm-a', method: 'agent.setReclaim', params: { idleMs: 0, unattendedMs: 5 }, timeoutMs: 10_000 },
    ]);
    expect(logs().filter((l) => l.event === 'reclaim_pushed')).toHaveLength(2);
  });

  test('pushAll 发给此刻在线的每一台', async () => {
    const { pusher, request, calls, setOnline } = setup();
    pusher.attach(request);
    setOnline(['vm-x', 'vm-y', 'vm-z']);
    await pusher.pushAll();
    expect(calls.map((c) => c.vmId).sort()).toEqual(['vm-x', 'vm-y', 'vm-z']);
  });

  test('失败只记 reclaim_push_failed 和结果类别，一台失败不影响别的', async () => {
    const { pusher, request, calls, logs } = setup((vmId) =>
      vmId === 'vm-a' ? { ok: false, error: 'rpc', rpc: { code: 'BAD_REQUEST', message: 'x' } } : { ok: false, error: 'timeout' },
    );
    pusher.attach(request);
    await pusher.pushAll();
    expect(calls).toHaveLength(2);
    const failed = logs().filter((l) => l.event === 'reclaim_push_failed');
    expect(failed.map((l) => [l.vmId, l.error]).sort()).toEqual([
      ['vm-a', 'BAD_REQUEST'],
      ['vm-b', 'timeout'],
    ]);
  });
});
