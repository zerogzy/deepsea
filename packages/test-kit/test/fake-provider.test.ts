// 假的建 VM 接口（p2-manager 任务 2.5）。
import { describe, expect, test } from 'vitest';
import { createFakeProvider, FakeProviderError } from '../src/fake-provider.ts';

const SPEC = { vmId: 'vm-000000000001', cpuCount: 2, memoryMiB: 4096, diskGiB: 40, agentToken: 'deepsea_at_fake-token-for-tests' };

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

  // 第 1 轮审查 E9：真实接口对没有的 VM 做 restart、ejectSeed 会失败，同一个 vmId 不会建两次
  test('对没建过、建失败了或已销毁的 VM 调 restart、ejectSeed 抛错（不是 FakeProviderError），并记下这次调用', async () => {
    const p = createFakeProvider();
    await expect(p.restart(SPEC.vmId, null)).rejects.toThrow(/restart.*not created/);
    await expect(p.ejectSeed(SPEC.vmId, null)).rejects.toThrow(/ejectSeed.*not created/);
    await expect(p.restart(SPEC.vmId, null)).rejects.not.toBeInstanceOf(FakeProviderError);

    p.failNext('create');
    await expect(p.create(SPEC)).rejects.toBeInstanceOf(FakeProviderError);
    await expect(p.restart(SPEC.vmId, null)).rejects.toThrow(/not created/);

    const ok = { ...SPEC, vmId: 'vm-000000000002' };
    const { providerData } = await p.create(ok);
    await p.ejectSeed(ok.vmId, providerData);
    await p.restart(ok.vmId, providerData);
    await p.destroy(ok.vmId, providerData);
    await expect(p.restart(ok.vmId, providerData)).rejects.toThrow(/destroyed/);
    await expect(p.ejectSeed(ok.vmId, providerData)).rejects.toThrow(/destroyed/);
    expect(p.count('restart')).toBe(5);
  });

  test('同一个 vmId 再 create 抛错（第一次还在进行、成功了、失败了都算）；destroy 保持幂等', async () => {
    const p = createFakeProvider();
    const h = p.hold('create');
    const first = p.create(SPEC);
    await h.reached;
    await expect(p.create(SPEC)).rejects.toThrow(/create.*already/);
    h.release();
    const { providerData } = await first;
    await expect(p.create(SPEC)).rejects.toThrow(/already/);

    p.failNext('create');
    const other = { ...SPEC, vmId: 'vm-000000000003' };
    await expect(p.create(other)).rejects.toBeInstanceOf(FakeProviderError);
    await expect(p.create(other)).rejects.toThrow(/already/);

    await p.destroy(SPEC.vmId, providerData);
    await expect(p.destroy(SPEC.vmId, providerData)).resolves.toBeUndefined();
    await expect(p.destroy('vm-0000000000ff', null)).resolves.toBeUndefined();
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
