// 单元测试：VM 的新建、分配、重启和操作队列（p2-manager 任务 7.4，design.md 决策 8）。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, createFakeProvider, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeClock, FakeProvider } from '../../packages/test-kit/src/index.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store, VmPatch } from '../src/store/index.ts';
import { checkSpec, VmLifecycle } from '../src/vm/lifecycle.ts';
import { UnavailableProvider } from '../src/vm/provider.ts';
import type { VmProvider } from '../src/vm/provider.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function setup(provider: VmProvider = createFakeProvider()): { store: Store; vms: VmLifecycle; logs: string[]; provider: VmProvider; clock: FakeClock } {
  const store = openStore(path.join(makeTempDir('vm-unit'), 'moor.db'));
  opened.push(store);
  const logs: string[] = [];
  const clock = createFakeClock();
  const vms = new VmLifecycle({ store, clock, logger: createLogger((l) => logs.push(l)), provider });
  return { store, vms, logs, provider, clock };
}

const SPEC = { cpuCount: 2, memoryMiB: 4096, diskGiB: 64 };

function newVm(vms: VmLifecycle, name: string): string {
  const r = vms.create({ name, ...SPEC });
  if (!r.ok) throw new Error(r.error);
  return r.vm.id;
}

describe('checkSpec', () => {
  test('按 name、cpuCount、memoryMiB、diskGiB 的顺序报第一个不合规的', () => {
    expect(checkSpec({ name: 'a', ...SPEC })).toBeUndefined();
    expect(checkSpec({ name: '', cpuCount: 0, memoryMiB: 0, diskGiB: 0 })).toBe('name');
    expect(checkSpec({ name: 'a', cpuCount: 0, memoryMiB: 0, diskGiB: 0 })).toBe('cpuCount');
    expect(checkSpec({ name: 'a', cpuCount: 1, memoryMiB: 1023, diskGiB: 0 })).toBe('memoryMiB');
    expect(checkSpec({ name: 'a', cpuCount: 1, memoryMiB: 1024, diskGiB: 15 })).toBe('diskGiB');
    expect(checkSpec({ name: 'a'.repeat(65), ...SPEC })).toBe('name');
    expect(checkSpec({ name: '😀'.repeat(64), ...SPEC })).toBeUndefined();
    for (const v of [1.5, '2', Number.NaN, Number.MAX_SAFE_INTEGER + 1, null]) expect(checkSpec({ name: 'a', ...SPEC, cpuCount: v }), String(v)).toBe('cpuCount');
  });
});

describe('新建', () => {
  test('建 VM 的接口不可用时回 no_provider，不建记录', () => {
    const { store, vms } = setup(new UnavailableProvider());
    expect(vms.create({ name: 'vm-a', ...SPEC })).toEqual({ ok: false, error: 'no_provider' });
    expect(store.vms.list()).toEqual([]);
  });

  test('create 失败时标 provider_error，日志只有错误的类型名', async () => {
    const provider = createFakeProvider();
    const { store, vms, logs } = setup(provider);
    provider.failNext('create');
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    expect(store.vms.get(id)?.createFailed).toBe('provider_error');
    const line = logs.find((l) => l.includes('vm_create_failed'))!;
    expect(JSON.parse(line)).toMatchObject({ event: 'vm_create_failed', vmId: id, errorName: 'FakeProviderError' });
    expect(logs.join('\n')).not.toContain('fake provider: create failed');
    expect(logs.join('\n')).not.toContain(provider.agentToken(id)!);
  });

  test('凭据原文只交给 create，库里只有哈希', async () => {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    const id = newVm(vms, 'vm-a');
    const token = provider.agentToken(id)!;
    expect(token).toMatch(/^moor_at_[A-Za-z0-9_-]{43}$/);
    await vms.idle(id);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM vms').all())).not.toContain(token);
  });
});

describe('分配', () => {
  function readyWithAlice(): { store: Store; vms: VmLifecycle; id: string; alice: number; provider: FakeProvider } {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    const id = newVm(vms, 'vm-a');
    store.vms.update(id, { state: 'ready' });
    const alice = store.subAccounts.insert({ username: 'alice', passwordHash: 'x', disabled: false, createdAt: 0 }).id;
    return { store, vms, id, alice, provider };
  }

  test('六种拒绝按决策 8 的顺序，拒绝时什么都不改', async () => {
    const { store, vms, id, alice } = readyWithAlice();
    const bob = store.subAccounts.insert({ username: 'bob', passwordHash: 'x', disabled: true, createdAt: 0 }).id;
    const other = newVm(vms, 'vm-b');
    store.vms.update(other, { state: 'assigned', assignedTo: alice, assignedUsername: 'alice' });
    // 等后台的 create 存完 providerData，下面"什么都不改"的比较才不受它影响
    await vms.idle(id);
    await vms.idle(other);
    // 每一行同时满足它和它后面所有的拒绝条件，回的应当是它自己的
    const cases: Array<[VmPatch, number, string]> = [
      [{ state: 'destroyed', createFailed: 'timeout', destroying: true }, bob, 'destroyed'],
      [{ state: 'creating', createFailed: 'timeout', destroying: true }, bob, 'create_failed'],
      [{ state: 'assigned', createFailed: null, destroying: true }, bob, 'destroying'],
      [{ state: 'assigned', destroying: false }, bob, 'already_assigned'],
      [{ state: 'awaiting_auth' }, bob, 'not_ready'],
      [{ state: 'ready' }, 999, 'no_such_sub_account'],
      [{ state: 'ready' }, bob, 'sub_account_disabled'],
      [{ state: 'ready' }, alice, 'already_has_vm'],
    ];
    for (const [patch, sub, error] of cases) {
      store.vms.update(id, { createFailed: null, destroying: false, ...patch });
      const before = store.vms.get(id);
      expect(await vms.assign(id, sub), error).toEqual({ ok: false, error });
      expect(store.vms.get(id), error).toEqual(before);
    }
    expect(vms.ownerOf(id)).toBeUndefined();
    expect(await vms.assign('vm-000000000000', alice)).toEqual({ ok: false, error: 'not_found' });
  });

  test('成功：assigned，记下子账号和用户名快照，内存的分配关系同步', async () => {
    const { store, vms, id, alice } = readyWithAlice();
    const r = await vms.assign(id, alice);
    expect(r.ok).toBe(true);
    expect(store.vms.get(id)).toMatchObject({ state: 'assigned', assignedTo: alice, assignedUsername: 'alice' });
    expect(vms.ownerOf(id)).toBe(alice);
    // 重新打开（重启）后从库里读出分配关系
    const again = new VmLifecycle({ store, clock: createFakeClock(), logger: createLogger(() => {}), provider: createFakeProvider() });
    expect(again.ownerOf(id)).toBe(alice);
  });

  test('两个分配请求同时到达（同一个子账号、两台 VM），只有一个成功', async () => {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    const alice = store.subAccounts.insert({ username: 'alice', passwordHash: 'x', disabled: false, createdAt: 0 }).id;
    const a = newVm(vms, 'vm-a');
    // vm-b 的 create 停住：它的分配排在 create 后面，等 vm-a 分配完才轮到
    const held = provider.hold('create');
    const b = newVm(vms, 'vm-b');
    await held.reached;
    store.vms.update(a, { state: 'ready' });
    store.vms.update(b, { state: 'ready' });
    const pb = vms.assign(b, alice);
    const pa = vms.assign(a, alice);
    expect(await pa).toMatchObject({ ok: true });
    held.release();
    expect(await pb).toEqual({ ok: false, error: 'already_has_vm' });
    expect(store.vms.list().filter((v) => v.assignedTo === alice).map((v) => v.id)).toEqual([a]);
  });
});

describe('重启和队列', () => {
  test('重启排在还在进行的 create 后面，拿到 create 存下的 providerData', async () => {
    const provider = createFakeProvider();
    const { vms } = setup(provider);
    const held = provider.hold('create');
    const id = newVm(vms, 'vm-a');
    await held.reached;
    const p = vms.restart(id);
    expect(provider.count('restart')).toBe(0);
    held.release();
    expect((await p).ok).toBe(true);
    expect(provider.calls.find((c) => c.method === 'restart')?.providerData).toEqual({ fakeVmId: id });
  });

  test('前一个操作失败不影响后面的；重启失败回 restart_failed', async () => {
    const provider = createFakeProvider();
    const { vms, logs } = setup(provider);
    const id = newVm(vms, 'vm-a');
    provider.failNext('restart');
    expect(await vms.restart(id)).toEqual({ ok: false, error: 'restart_failed' });
    expect(logs.join('\n')).not.toContain('fake provider: restart failed');
    expect((await vms.restart(id)).ok).toBe(true);
  });
});

// 第 8 组：中转端连上、在线状态、接入凭据的内存缓存（design.md 决策 3、8）
describe('中转端连上和在线状态', () => {
  test('creating 连上转 awaiting_auth，ejectSeed 排在 create 之后、只调一次；同时连上两次也只调一次', async () => {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    const held = provider.hold('create');
    const id = newVm(vms, 'vm-a');
    await held.reached;
    vms.agentConnected(id);
    vms.agentConnected(id);
    expect(store.vms.get(id)?.state).toBe('awaiting_auth');
    expect(provider.count('ejectSeed')).toBe(0);
    held.release();
    await vms.idle(id);
    expect(provider.count('ejectSeed', id)).toBe(1);
    expect(provider.calls.find((c) => c.method === 'ejectSeed')?.providerData).toEqual({ fakeVmId: id });
    expect(store.vms.get(id)?.seedEjected).toBe(true);
    vms.agentDisconnected(id);
    vms.agentConnected(id);
    await vms.idle(id);
    expect(provider.count('ejectSeed', id)).toBe(1);
  });

  test('ejectSeed 失败记 eject_seed_failed（只有类型名），下次连上再试；已不是 creating 的不改状态', async () => {
    const provider = createFakeProvider();
    const { store, vms, logs } = setup(provider);
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    provider.failNext('ejectSeed');
    vms.agentConnected(id);
    await vms.idle(id);
    expect(store.vms.get(id)?.seedEjected).toBe(false);
    const failed = logs.map((l) => JSON.parse(l) as Record<string, unknown>).find((e) => e.event === 'eject_seed_failed');
    expect(failed).toMatchObject({ vmId: id, errorName: 'FakeProviderError' });
    expect(logs.join('\n')).not.toContain('fake provider');
    store.vms.update(id, { state: 'ready' });
    vms.agentDisconnected(id);
    vms.agentConnected(id);
    await vms.idle(id);
    expect(provider.count('ejectSeed', id)).toBe(2);
    expect(store.vms.get(id)?.seedEjected).toBe(true);
    expect(store.vms.get(id)?.state).toBe('ready');
  });

  test('标了 createFailed 的：接受连接，状态和标记都不变，不弹 seed', async () => {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    provider.failNext('create');
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.agentConnected(id);
    await vms.idle(id);
    expect(store.vms.get(id)).toMatchObject({ state: 'creating', createFailed: 'provider_error', seedEjected: false });
    expect(provider.count('ejectSeed')).toBe(0);
    expect(vms.isOnline(id)).toBe(true);
  });

  test('last_seen_at：收到帧只改内存，每 60 秒和断开时写回；都不在线后不再定时写', async () => {
    const { store, vms, clock } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.agentConnected(id);
    const t0 = clock.now();
    clock.advance(10_000);
    vms.agentSeen(id);
    expect(store.vms.get(id)?.lastSeenAt).toBeNull();
    clock.advance(50_000);
    expect(store.vms.get(id)?.lastSeenAt).toBe(t0 + 10_000);
    clock.advance(5_000);
    vms.agentSeen(id);
    vms.agentDisconnected(id);
    expect(vms.isOnline(id)).toBe(false);
    expect(store.vms.get(id)?.lastSeenAt).toBe(t0 + 65_000);
    // 不在线时收到的"帧"（被替换的旧连接）不算
    vms.agentSeen(id);
    clock.advance(120_000);
    expect(store.vms.get(id)?.lastSeenAt).toBe(t0 + 65_000);
    expect(clock.pending()).toBe(0);
  });

  test('close 停掉定时写回，并写回内存里的值', async () => {
    const { store, vms, clock } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.agentConnected(id);
    clock.advance(1_000);
    vms.agentSeen(id);
    vms.close();
    expect(store.vms.get(id)?.lastSeenAt).toBe(clock.now());
    expect(clock.pending()).toBe(0);
  });

  test('接入凭据：按原文查到 VM；哈希被清空或已销毁后查不到；重新打开数据库后从库里恢复缓存', async () => {
    const provider = createFakeProvider();
    const { store, vms, clock } = setup(provider);
    const a = newVm(vms, 'vm-a');
    const b = newVm(vms, 'vm-b');
    const tokenA = (provider as FakeProvider).agentToken(a)!;
    const tokenB = (provider as FakeProvider).agentToken(b)!;
    expect(vms.authenticateAgent(tokenA)).toEqual({ agentId: a, label: 'vm-a' });
    expect(vms.authenticateAgent('moor_at_nope')).toBeNull();
    const again = new VmLifecycle({ store, clock, logger: createLogger(() => {}), provider });
    expect(again.authenticateAgent(tokenB)).toEqual({ agentId: b, label: 'vm-b' });
    store.vms.update(a, { agentTokenHash: null });
    expect(vms.authenticateAgent(tokenA)).toBeNull();
    store.vms.update(b, { state: 'destroyed' });
    expect(vms.authenticateAgent(tokenB)).toBeNull();
  });

  test('vmOf 和 dropOwner：按内存的分配关系查，dropOwner 只改内存', async () => {
    const { store, vms } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    store.vms.update(id, { state: 'ready' });
    const sub = store.subAccounts.insert({ username: 'alice', passwordHash: 'x', disabled: false, createdAt: 0 });
    expect((await vms.assign(id, sub.id)).ok).toBe(true);
    expect(vms.vmOf(sub.id)).toBe(id);
    expect(vms.vmOf(sub.id + 1)).toBeUndefined();
    vms.dropOwner(id);
    expect(vms.ownerOf(id)).toBeUndefined();
    expect(vms.vmOf(sub.id)).toBeUndefined();
    expect(store.vms.get(id)?.assignedTo).toBe(sub.id);
  });
});
