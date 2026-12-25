// 单元测试：VM 的新建、分配、重启和操作队列（p2-manager 任务 7.4，design.md 决策 8）。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { FAKE_CLOCK_START, createFakeClock, createFakeProvider, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeClock, FakeProvider } from '../../packages/test-kit/src/index.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store, VmPatch } from '../src/store/index.ts';
import { CREATE_TIMEOUT_MS, checkSpec, VmLifecycle } from '../src/vm/lifecycle.ts';
import { UnavailableProvider } from '../src/vm/provider.ts';
import type { VmProvider } from '../src/vm/provider.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function setup(provider: VmProvider = createFakeProvider()): { store: Store; vms: VmLifecycle; logs: string[]; provider: VmProvider; clock: FakeClock } {
  const store = openStore(path.join(makeTempDir('vm-unit'), 'deepsea.db'));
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
    expect(token).toMatch(/^deepsea_at_[A-Za-z0-9_-]{43}$/);
    await vms.idle(id);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM vms').all())).not.toContain(token);
  });
});

describe('创建超时', () => {
  test('15 分钟差 1 毫秒还没标，到点标 timeout 并记日志', async () => {
    const { store, vms, logs, clock } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    clock.advance(CREATE_TIMEOUT_MS - 1);
    expect(store.vms.get(id)?.createFailed).toBeNull();
    clock.advance(1);
    expect(store.vms.get(id)?.createFailed).toBe('timeout');
    expect(logs.some((l) => l.includes('vm_create_timeout'))).toBe(true);
  });

  test('中转端连上后不再标；连上又断开也不标', async () => {
    const { store, vms, clock } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.agentConnected(id);
    vms.agentDisconnected(id);
    clock.advance(CREATE_TIMEOUT_MS);
    expect(store.vms.get(id)?.createFailed).toBeNull();
  });

  test('已标 provider_error 的不改成 timeout', async () => {
    const provider = createFakeProvider();
    const { store, vms, clock } = setup(provider);
    provider.failNext('create');
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    clock.advance(CREATE_TIMEOUT_MS);
    expect(store.vms.get(id)?.createFailed).toBe('provider_error');
  });

  test('重启后按 created_at 补算剩下的时间；已过期限的立即标', async () => {
    const { store, vms, clock } = setup();
    const a = newVm(vms, 'vm-a');
    await vms.idle(a);
    clock.advance(10 * 60_000);
    const b = newVm(vms, 'vm-b');
    await vms.idle(b);
    vms.close();
    clock.advance(6 * 60_000);
    // 管理端重启：同一个库重新建 VmLifecycle（关闭前的计时器已取消）
    const again = new VmLifecycle({ store, clock, logger: createLogger(() => {}), provider: createFakeProvider() });
    expect(store.vms.get(a)?.createFailed).toBeNull();
    clock.advance(0);
    expect(store.vms.get(a)?.createFailed).toBe('timeout');
    clock.advance(9 * 60_000 - 1);
    expect(store.vms.get(b)?.createFailed).toBeNull();
    clock.advance(1);
    expect(store.vms.get(b)?.createFailed).toBe('timeout');
    again.close();
  });

  test('close 之后计时器不再触发', async () => {
    const { store, vms, clock } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.close();
    clock.advance(CREATE_TIMEOUT_MS);
    expect(store.vms.get(id)?.createFailed).toBeNull();
  });
});

describe('Claude 授权成功（signedIn）', () => {
  test('awaiting_auth 转为 ready、去掉 loginInvalid；ready 和 assigned 的状态不变；已销毁、正在销毁的不动', async () => {
    const { store, vms } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    vms.agentConnected(id);
    store.vms.update(id, { loginInvalid: true });
    vms.signedIn(id);
    expect(store.vms.get(id)).toMatchObject({ state: 'ready', loginInvalid: false });
    store.vms.update(id, { state: 'assigned', loginInvalid: true });
    vms.signedIn(id);
    expect(store.vms.get(id)).toMatchObject({ state: 'assigned', loginInvalid: false });
    store.vms.update(id, { destroying: true, loginInvalid: true });
    vms.signedIn(id);
    expect(store.vms.get(id)).toMatchObject({ loginInvalid: true });
    store.vms.update(id, { state: 'destroyed', destroying: false });
    vms.signedIn(id);
    expect(store.vms.get(id)).toMatchObject({ state: 'destroyed', loginInvalid: true });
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
    // 格式对、没登记过的凭据：走到按哈希查表、查不到
    expect(vms.authenticateAgent(`deepsea_at_${'n'.repeat(43)}`)).toBeNull();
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

describe('收回和删除（任务 9.5，决策 8）', () => {
  type Step = { step: string; detail?: unknown };

  /** 记下每一步的假网关和包了一层的建 VM 接口，步骤按发生顺序记在同一个数组里。 */
  async function destroyable(opts: { online?: boolean; logout?: 'ok' | 'rpc' | 'timeout' } = {}) {
    const provider = createFakeProvider();
    const steps: Step[] = [];
    const wrapped: VmProvider = {
      create: (s) => provider.create(s),
      ejectSeed: (id, d) => provider.ejectSeed(id, d),
      restart: (id, d) => provider.restart(id, d),
      state: (id, d) => provider.state(id, d),
      destroy: (id, d) => {
        steps.push({ step: 'provider.destroy', detail: { tokenHash: ctx.store.vms.get(id)?.agentTokenHash ?? null } });
        return provider.destroy(id, d);
      },
    };
    const ctx = setup(wrapped);
    const { store, vms } = ctx;
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    store.vms.update(id, { state: 'ready' });
    const sub = store.subAccounts.insert({ username: 'alice', passwordHash: 'x', disabled: false, createdAt: 0 });
    expect((await vms.assign(id, sub.id)).ok).toBe(true);
    if (opts.online ?? true) {
      vms.agentConnected(id);
      await vms.idle(id);
    }
    const token = provider.agentToken(id)!;
    vms.attachAgents({
      disconnectAgentClients: (vmId, code) => {
        const row = store.vms.get(vmId)!;
        steps.push({ step: 'clients', detail: { code, destroying: row.destroying, owner: vms.ownerOf(vmId) ?? null } });
        return 1;
      },
      requestAgent: (async (vmId: string, method: string, _params: unknown, o: { timeoutMs: number }) => {
        steps.push({ step: 'request', detail: { method, timeoutMs: o.timeoutMs } });
        const kind = opts.logout ?? 'ok';
        if (kind === 'ok') return { ok: true, result: {} };
        if (kind === 'rpc') return { ok: false, error: 'rpc', rpc: { code: 'EXEC_FAILED', message: 'x' } };
        return { ok: false, error: 'timeout' };
      }) as never,
      disconnectAgent: (vmId) => {
        steps.push({ step: 'agent', detail: { tokenHash: store.vms.get(vmId)?.agentTokenHash ?? null } });
        return true;
      },
    });
    return { ...ctx, id, sub, token, steps, provider };
  }

  test('按顺序：标 destroying、去掉分配 → 4002 断开使用端 → agent.logout → 清空凭据再断开中转端 → destroy', async () => {
    const { store, vms, id, sub, token, steps, logs } = await destroyable();
    const r = await vms.destroy(id, 'vm-a');
    expect(r.ok).toBe(true);
    expect(steps).toEqual([
      { step: 'clients', detail: { code: 4002, destroying: true, owner: null } },
      { step: 'request', detail: { method: 'agent.logout', timeoutMs: 30_000 } },
      { step: 'agent', detail: { tokenHash: null } },
      { step: 'provider.destroy', detail: { tokenHash: null } },
    ]);
    const row = store.vms.get(id)!;
    expect(row.state).toBe('destroyed');
    expect(row.destroying).toBe(false);
    expect(row.destroyedAt).toBe(FAKE_CLOCK_START);
    expect(vms.ownerOf(id)).toBeUndefined();
    expect(vms.vmOf(sub.id)).toBeUndefined();
    expect(vms.liveVmOf(sub.id)).toBeUndefined();
    expect(vms.authenticateAgent(token)).toBeNull();
    expect(logs.join('\n')).not.toContain(token);
  });

  test('中转端不在线：不发 agent.logout，照样作废凭据、销毁', async () => {
    const { store, vms, id, steps, logs } = await destroyable({ online: false });
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(true);
    expect(steps.map((s) => s.step)).toEqual(['clients', 'agent', 'provider.destroy']);
    expect(store.vms.get(id)!.state).toBe('destroyed');
    expect(logs.some((l) => l.includes('"vm_destroy_logout"') && l.includes('skipped_offline'))).toBe(true);
  });

  test('agent.logout 回错误或超时：记下结果类别，继续往下走', async () => {
    for (const logout of ['rpc', 'timeout'] as const) {
      const { store, vms, id, steps, logs } = await destroyable({ logout });
      expect((await vms.destroy(id, 'vm-a')).ok, logout).toBe(true);
      expect(steps.map((s) => s.step), logout).toEqual(['clients', 'request', 'agent', 'provider.destroy']);
      expect(store.vms.get(id)!.state, logout).toBe('destroyed');
      const want = logout === 'rpc' ? 'EXEC_FAILED' : 'timeout';
      expect(logs.some((l) => l.includes('"vm_destroy_logout"') && l.includes(want)), logout).toBe(true);
    }
  });

  test('destroy 失败：保持 destroying、凭据已作废；重试跳过前几步，直接再调 destroy', async () => {
    const { store, vms, id, token, steps, provider } = await destroyable();
    provider.failNext('destroy');
    expect(await vms.destroy(id, 'vm-a')).toEqual({ ok: false, error: 'destroy_failed' });
    let row = store.vms.get(id)!;
    expect(row.state).toBe('assigned');
    expect(row.destroying).toBe(true);
    expect(row.agentTokenHash).toBeNull();
    expect(vms.authenticateAgent(token)).toBeNull();
    expect(vms.ownerOf(id)).toBeUndefined();
    steps.length = 0;
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(true);
    expect(steps.map((s) => s.step)).toEqual(['provider.destroy']);
    row = store.vms.get(id)!;
    expect(row.state).toBe('destroyed');
    expect(row.destroying).toBe(false);
  });

  // 第 1 轮审查 B2：标了 destroying、还没作废凭据时管理端停了，重启后这台 VM 不能恢复分配关系和接入凭据缓存
  test('重启时 destroying 的 VM 不进分配关系和凭据缓存；重试收回按中转端不在线处理', async () => {
    const { store, id, sub, token, steps, clock, provider } = await destroyable();
    store.vms.update(id, { destroying: true });
    expect(store.vms.get(id)!.agentTokenHash).not.toBeNull();
    const again = new VmLifecycle({ store, clock, logger: createLogger(() => {}), provider });
    expect(again.ownerOf(id)).toBeUndefined();
    expect(again.vmOf(sub.id)).toBeUndefined();
    expect(again.authenticateAgent(token)).toBeNull();
    // 对照：没在销毁的同一行照常恢复
    store.vms.update(id, { destroying: false });
    const control = new VmLifecycle({ store, clock, logger: createLogger(() => {}), provider });
    expect(control.authenticateAgent(token)).toEqual({ agentId: id, label: 'vm-a' });
    expect(control.ownerOf(id)).toBe(sub.id);
    store.vms.update(id, { destroying: true });
    // 重试收回：中转端连不上，不发 agent.logout，照常作废凭据、销毁
    const logs: string[] = [];
    const retry = new VmLifecycle({ store, clock, logger: createLogger((l) => logs.push(l)), provider });
    steps.length = 0;
    retry.attachAgents({
      disconnectAgentClients: () => {
        steps.push({ step: 'clients' });
        return 0;
      },
      requestAgent: (async () => {
        steps.push({ step: 'request' });
        return { ok: true, result: {} };
      }) as never,
      disconnectAgent: () => {
        steps.push({ step: 'agent' });
        return false;
      },
    });
    expect((await retry.destroy(id, 'vm-a')).ok).toBe(true);
    expect(steps.map((s) => s.step)).toEqual(['clients', 'agent']);
    expect(store.vms.get(id)!.agentTokenHash).toBeNull();
    expect(store.vms.get(id)!.state).toBe('destroyed');
    expect(logs.some((l) => l.includes('"vm_destroy_logout"') && l.includes('skipped_offline'))).toBe(true);
  });

  test('销毁成功后这台 VM 的未处理告警标为已处理；失败时不动；别的 VM 的告警不动（决策 8 第 7 步）', async () => {
    const { store, vms, id, provider, clock } = await destroyable();
    const other = newVm(vms, 'vm-b');
    const mine = store.alerts.insert({ at: 1, kind: 'login_invalid', vmId: id, subAccountId: null, source: null, detail: null });
    const resolvedBefore = store.alerts.insert({ at: 2, kind: 'connectors', vmId: id, subAccountId: null, source: null, detail: { names: ['claude.ai A'] } });
    store.alerts.resolve(resolvedBefore.id, 5);
    const theirs = store.alerts.insert({ at: 3, kind: 'login_invalid', vmId: other, subAccountId: null, source: null, detail: null });
    provider.failNext('destroy');
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(false);
    expect(store.alerts.get(mine.id)!.resolvedAt).toBeNull();
    clock.advance(1000);
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(true);
    expect(store.alerts.get(mine.id)!.resolvedAt).toBe(FAKE_CLOCK_START + 1000);
    expect(store.alerts.get(resolvedBefore.id)!.resolvedAt).toBe(5);
    expect(store.alerts.get(theirs.id)!.resolvedAt).toBeNull();
  });

  test('确认名不对：什么都不做', async () => {
    const { store, vms, id, sub, steps } = await destroyable();
    for (const bad of ['vm-b', 'VM-A', '', undefined, 1, null]) {
      expect(await vms.destroy(id, bad), String(bad)).toEqual({ ok: false, error: 'confirm_mismatch' });
    }
    expect(steps).toEqual([]);
    const row = store.vms.get(id)!;
    expect(row.destroying).toBe(false);
    expect(row.agentTokenHash).not.toBeNull();
    expect(vms.ownerOf(id)).toBe(sub.id);
  });

  test('已销毁的再销毁回 destroyed；没有的回 not_found', async () => {
    const { vms, id, steps } = await destroyable();
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(true);
    steps.length = 0;
    expect(await vms.destroy(id, 'vm-a')).toEqual({ ok: false, error: 'destroyed' });
    expect(await vms.destroy('vm-000000000000', 'vm-a')).toEqual({ ok: false, error: 'not_found' });
    expect(steps).toEqual([]);
  });

  test('没接上网关时照样销毁（当作中转端不在线）', async () => {
    const { store, vms } = setup();
    const id = newVm(vms, 'vm-a');
    await vms.idle(id);
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(true);
    expect(store.vms.get(id)!.state).toBe('destroyed');
  });

  test('liveVmOf 查得到上次没销毁成功、还在 destroying 的 VM；destroyForDeletion 不核对名字', async () => {
    const { vms, id, sub, provider } = await destroyable();
    provider.failNext('destroy');
    expect((await vms.destroy(id, 'vm-a')).ok).toBe(false);
    expect(vms.vmOf(sub.id)).toBeUndefined();
    expect(vms.liveVmOf(sub.id)).toBe(id);
    expect((await vms.destroyForDeletion(id)).ok).toBe(true);
    expect(vms.liveVmOf(sub.id)).toBeUndefined();
  });

  test('销毁排在还在进行的 create 后面', async () => {
    const provider = createFakeProvider();
    const { store, vms } = setup(provider);
    const h = provider.hold('create');
    const id = newVm(vms, 'vm-a');
    await h.reached;
    const p = vms.destroy(id, 'vm-a');
    await Promise.resolve();
    expect(provider.count('destroy')).toBe(0);
    h.release();
    expect((await p).ok).toBe(true);
    expect(provider.calls.map((c) => c.method)).toEqual(['create', 'destroy']);
    expect(store.vms.get(id)!.state).toBe('destroyed');
  });

  // 第 1 轮审查 B13：关闭时等所有队列跑完，等的时候又排进来的也等
  test('drain：等到队列里的操作都结束，包括等的时候又排进来的', async () => {
    const provider = createFakeProvider();
    const { vms } = setup(provider);
    await vms.drain();
    const h1 = provider.hold('create');
    const a = newVm(vms, 'vm-a');
    await h1.reached;
    let done = false;
    const d = vms.drain().then(() => {
      done = true;
    });
    const h2 = provider.hold('restart');
    const r = vms.restart(a);
    h1.release();
    await h2.reached;
    // 让已就绪的微任务都跑完：restart 停在 hold 上，drain 不该结束
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    h2.release();
    expect((await r).ok).toBe(true);
    await d;
    expect(done).toBe(true);
  });

  // 第 1 轮审查 B11：销毁成功后调 onDestroyed（app 接到重算重复账号）；失败时不调；回调抛错不影响结果
  test('onDestroyed：销毁成功后调一次，此时已是 destroyed；destroy 失败时不调；回调抛错照样回成功', async () => {
    const provider = createFakeProvider();
    const store = openStore(path.join(makeTempDir('vm-unit'), 'deepsea.db'));
    opened.push(store);
    const logs: string[] = [];
    const seen: Array<{ vmId: string; state: string }> = [];
    let throwIt = false;
    const vms = new VmLifecycle({
      store,
      clock: createFakeClock(),
      logger: createLogger((l) => logs.push(l)),
      provider,
      onDestroyed: (vmId) => {
        seen.push({ vmId, state: store.vms.get(vmId)!.state });
        if (throwIt) throw new Error('boom');
      },
    });
    const a = newVm(vms, 'vm-a');
    await vms.idle(a);
    provider.failNext('destroy');
    expect((await vms.destroy(a, 'vm-a')).ok).toBe(false);
    expect(seen).toEqual([]);
    expect((await vms.destroy(a, 'vm-a')).ok).toBe(true);
    expect(seen).toEqual([{ vmId: a, state: 'destroyed' }]);
    const b = newVm(vms, 'vm-b');
    await vms.idle(b);
    throwIt = true;
    expect((await vms.destroyForDeletion(b)).ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(logs.some((l) => l.includes('"vm_on_destroyed_failed"'))).toBe(true);
  });
});
