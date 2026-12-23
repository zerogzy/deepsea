// 假的建 VM 接口（p2-manager 任务 2.5）。
import { describe, expect, test } from 'vitest';
import { createFakeProvider, FakeProviderError } from '../src/fake-provider.ts';

const SPEC = { vmId: 'vm-000000000001', cpuCount: 2, memoryMiB: 4096, diskGiB: 40, agentToken: 'moor_at_fake-token-for-tests' };

describe('createFakeProvider', () => {
  test('记下调用和截下的 agentToken；providerData 原样传回时记下', async () => {
    const p = createFakeProvider();
    const { providerData } = await p.create(SPEC);
    await p.restart(SPEC.vmId, providerData);
    expect(p.agentToken(SPEC.vmId)).toBe(SPEC.agentToken);
    expect(p.calls.map((c) => c.method)).toEqual(['create', 'restart']);
    expect(p.calls[0]!.spec).toEqual(SPEC);
    expect(p.calls[1]!.providerData).toEqual(providerData);
    expect(p.count('restart', SPEC.vmId)).toBe(1);
    expect(await p.state(SPEC.vmId, providerData)).toBe('running');
    await p.destroy(SPEC.vmId, providerData);
    expect(await p.state(SPEC.vmId, providerData)).toBe('missing');
  });

  test('failNext 只让下一次失败', async () => {
    const p = createFakeProvider();
    p.failNext('destroy');
    await expect(p.destroy(SPEC.vmId, null)).rejects.toBeInstanceOf(FakeProviderError);
    await expect(p.destroy(SPEC.vmId, null)).resolves.toBeUndefined();
    expect(p.count('destroy')).toBe(2);
  });

  test('hold 住的调用由测试放行后才完成', async () => {
    const p = createFakeProvider();
    const h = p.hold('create');
    let done = false;
    const pending = p.create(SPEC).then(() => (done = true));
    const call = await h.reached;
    expect(call.vmId).toBe(SPEC.vmId);
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    expect(done).toBe(false);
    h.release();
    await pending;
    expect(done).toBe(true);
    // hold 只管一次：下一次直接完成
    await p.create({ ...SPEC, vmId: 'vm-000000000002' });
  });

  test('hold 加 failNext：放行后失败', async () => {
    const p = createFakeProvider();
    const h = p.hold('destroy');
    p.failNext('destroy');
    const pending = p.destroy(SPEC.vmId, null);
    await h.reached;
    h.release();
    await expect(pending).rejects.toBeInstanceOf(FakeProviderError);
  });
});
