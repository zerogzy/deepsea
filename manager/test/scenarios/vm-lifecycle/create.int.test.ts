// 场景测试：vm-lifecycle / 新建 VM
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「新建 VM」，design.md 决策 8（新建的步骤），
// lifecycle.ts 文件头（参数规则、field 的先后顺序、no_provider 不建记录），api-vms.ts 文件头（HTTP 形状、状态码、VmView 字段，
// ID 格式不对按没有这台回 404），tasks.md 7.1 的安全项（响应里没有 providerData 和凭据哈希）。
//
// 本文件有"新建成功""参数不合规""名字重复"和补充的反例。"建 VM 失败"的断言里有"开始授权返回 409"，放第 11 组。
// 已销毁的 VM 用 store 直接改状态造出来（销毁接口在第 9 组）。
import { afterEach, expect, test } from 'vitest';
import { UnavailableProvider } from '../../../src/vm/provider.ts';
import { createFakeClock, FAKE_CLOCK_START, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { AGENT_TOKEN_RE, expectError, fakeOf, getVm, listVms, MISSING_VM_ID, VM_ID_RE, VM_VIEW_KEYS } from './helpers.ts';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

const GOOD = { name: 'vm-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64 };

async function setup(): Promise<{ m: TestManager; s: AdminClient }> {
  mgr = await startTestManager();
  return { m: mgr, s: await mgr.adminSession() };
}

test('vm-lifecycle / 新建 VM / 新建成功', async () => {
  const { m, s } = await setup();
  const fake = fakeOf(m);

  const res = await s.post('/admin/api/vms', GOOD);
  expect(res.status).toBe(201);
  expect(res.body.id).toMatch(VM_ID_RE);
  expect(res.body).toMatchObject({ name: 'vm-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64, state: 'creating', createFailed: null });
  const vmId = res.body.id as string;

  // 建 VM 的接口被调用一次，参数里有这些值和一个格式对的凭据
  expect(fake.count('create')).toBe(1);
  const call = fake.calls.find((c) => c.method === 'create')!;
  expect(call.vmId).toBe(vmId);
  expect(call.spec).toEqual({ vmId, cpuCount: 2, memoryMiB: 4096, diskGiB: 64, agentToken: expect.any(String) });
  expect(call.spec!.agentToken).toMatch(AGENT_TOKEN_RE);

  // GET 详情：state 为 creating
  expect((await getVm(s, vmId)).state).toBe('creating');
});

test('vm-lifecycle / 新建 VM / 参数不合规', async () => {
  const { m, s } = await setup();
  const fake = fakeOf(m);

  const res = await s.post('/admin/api/vms', { ...GOOD, memoryMiB: 512 });
  expectError(res, 400, 'bad_spec');
  expect(res.body.field).toBe('memoryMiB');
  // 建 VM 的接口没有被调用，也没有建记录
  expect(fake.count('create')).toBe(0);
  expect(await listVms(s)).toEqual([]);
});

test('vm-lifecycle / 新建 VM / 参数不合规（每个字段的边界）', async () => {
  const { m, s } = await setup();
  const fake = fakeOf(m);

  const bad: Array<[string, Record<string, unknown>, string]> = [
    ['name 0 个字符', { ...GOOD, name: '' }, 'name'],
    ['name 65 个字符', { ...GOOD, name: 'a'.repeat(65) }, 'name'],
    // lifecycle.ts 文件头：按码点数。65 个码点（130 个 UTF-16 单元）超长
    ['name 65 个码点', { ...GOOD, name: '😀'.repeat(65) }, 'name'],
    ['name 不是字符串', { ...GOOD, name: 123 }, 'name'],
    ['name 缺失', { cpuCount: 2, memoryMiB: 4096, diskGiB: 64 }, 'name'],
    ['cpuCount 0', { ...GOOD, cpuCount: 0 }, 'cpuCount'],
    ['cpuCount 小数', { ...GOOD, cpuCount: 1.5 }, 'cpuCount'],
    ['cpuCount 字符串', { ...GOOD, cpuCount: '2' }, 'cpuCount'],
    ['memoryMiB 1023', { ...GOOD, memoryMiB: 1023 }, 'memoryMiB'],
    ['diskGiB 15', { ...GOOD, diskGiB: 15 }, 'diskGiB'],
    ['diskGiB 缺失', { name: 'vm-a', cpuCount: 2, memoryMiB: 4096 }, 'diskGiB'],
  ];
  for (const [label, body, field] of bad) {
    const res = await s.post('/admin/api/vms', body);
    expectError(res, 400, 'bad_spec', label);
    expect(res.body.field, label).toBe(field);
  }
  // 错误响应不回显收到的值（admin/http.ts 文件头）
  const long = 'q'.repeat(65);
  expect((await s.post('/admin/api/vms', { ...GOOD, name: long })).text).not.toContain(long);
  expect(fake.count('create')).toBe(0);
  expect(await listVms(s)).toEqual([]);

  // 合规的边界值都能建
  const good: Array<[string, Record<string, unknown>]> = [
    ['name 1 个字符', { ...GOOD, name: 'b' }],
    ['name 64 个字符', { ...GOOD, name: 'c'.repeat(64) }],
    ['name 64 个码点', { ...GOOD, name: '😀'.repeat(64) }],
    ['cpuCount 1', { ...GOOD, name: 'vm-cpu1', cpuCount: 1 }],
    ['memoryMiB 1024', { ...GOOD, name: 'vm-mem1024', memoryMiB: 1024 }],
    ['diskGiB 16', { ...GOOD, name: 'vm-disk16', diskGiB: 16 }],
  ];
  for (const [label, body] of good) {
    const res = await s.post('/admin/api/vms', body);
    expect(res.status, `${label}（error=${String(res.body?.error)}）`).toBe(201);
    expect(res.body, label).toMatchObject({ name: body.name, cpuCount: body.cpuCount, memoryMiB: body.memoryMiB, diskGiB: body.diskGiB });
  }
  expect(fake.count('create')).toBe(good.length);
  expect((await listVms(s)).length).toBe(good.length);
});

test('vm-lifecycle / 新建 VM / 参数不合规（field 是第一个不合规的字段）', async () => {
  const { m, s } = await setup();
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ name: '', cpuCount: 0, memoryMiB: 0, diskGiB: 0 }, 'name'],
    [{ name: 'vm-a', cpuCount: 0, memoryMiB: 0, diskGiB: 0 }, 'cpuCount'],
    [{ name: 'vm-a', cpuCount: 1, memoryMiB: 0, diskGiB: 0 }, 'memoryMiB'],
    [{ name: 'vm-a', cpuCount: 1, memoryMiB: 1024, diskGiB: 0 }, 'diskGiB'],
    [{}, 'name'],
  ];
  for (const [body, field] of cases) {
    const res = await s.post('/admin/api/vms', body);
    expectError(res, 400, 'bad_spec', JSON.stringify(body));
    expect(res.body.field, JSON.stringify(body)).toBe(field);
  }
  expect(fakeOf(m).count('create')).toBe(0);
});

test('vm-lifecycle / 新建 VM / 名字重复', async () => {
  const { m, s } = await setup();
  await m.createVm('vm-a');

  const res = await s.post('/admin/api/vms', GOOD);
  expectError(res, 409, 'name_taken');
  // 第二次没有调建 VM 的接口，也没有建记录
  expect(fakeOf(m).count('create')).toBe(1);
  expect((await listVms(s)).map((v) => v.name)).toEqual(['vm-a']);
});

test('vm-lifecycle / 新建 VM / 名字重复（只和已销毁的 VM 重复时可以建）', async () => {
  const { m, s } = await setup();
  const { vmId: oldId } = await m.createVm('vm-a');
  m.store.vms.update(oldId, { state: 'destroyed', destroyedAt: Date.now() });

  const res = await s.post('/admin/api/vms', GOOD);
  expect(res.status, `error=${String(res.body?.error)}`).toBe(201);
  expect(res.body.id).not.toBe(oldId);
  expect(res.body.state).toBe('creating');
  // 列表里两台都在：已销毁的那台和新建的
  const list = await listVms(s);
  expect(list.map((v) => [v.id, v.name, v.state])).toEqual(
    expect.arrayContaining([
      [oldId, 'vm-a', 'destroyed'],
      [res.body.id, 'vm-a', 'creating'],
    ]),
  );
  expect(list.length).toBe(2);
});

test('vm-lifecycle / 新建 VM / 新建成功（建 VM 的接口不可用时回 503 no_provider，不建记录）', async () => {
  mgr = await startTestManager({ provider: new UnavailableProvider() });
  const s = await mgr.adminSession();

  const res = await s.post('/admin/api/vms', GOOD);
  expectError(res, 503, 'no_provider');
  expect(await listVms(s)).toEqual([]);
  expect(mgr.store.vms.list()).toEqual([]);
});

test('vm-lifecycle / 新建 VM / 新建成功（列表和详情的形状）', async () => {
  const clock = createFakeClock();
  mgr = await startTestManager({ clock });
  const s = await mgr.adminSession();
  const { vmId } = await mgr.createVm('vm-a');

  const expected = {
    id: vmId,
    name: 'vm-a',
    cpuCount: 2,
    memoryMiB: 4096,
    diskGiB: 64,
    state: 'creating',
    createFailed: null,
    destroying: false,
    online: false,
    lastSeenAt: null,
    subAccountId: null,
    subAccountName: null,
    createdAt: new Date(FAKE_CLOCK_START).toISOString(),
    assignedAt: null,
    destroyedAt: null,
    seedEjected: false,
    health: null,
    healthAt: null,
    loginInvalid: false,
    duplicateAccount: false,
    connectors: null,
    agentVersion: null,
    upToDate: null,
    upgrade: null,
  };

  const listRes = await s.get('/admin/api/vms');
  expect(listRes.status).toBe(200);
  expect(Object.keys(listRes.body)).toEqual(['vms']);
  expect(listRes.body.vms).toHaveLength(1);
  expect(Object.keys(listRes.body.vms[0]).sort()).toEqual(VM_VIEW_KEYS);
  expect(listRes.body.vms[0]).toEqual(expected);

  const one = await s.get(`/admin/api/vms/${vmId}`);
  expect(one.status).toBe(200);
  expect(Object.keys(one.body).sort()).toEqual(VM_VIEW_KEYS);
  expect(one.body).toEqual(expected);

  // 不含 providerData 和接入凭据的哈希
  for (const text of [listRes.text, one.text]) {
    expect(text).not.toContain('providerData');
    expect(text).not.toContain('agentTokenHash');
    expect(text).not.toContain('fakeVmId');
  }
});

test('vm-lifecycle / 新建 VM / 新建成功（没有的 ID 和格式不对的 ID 回 404）', async () => {
  const { m, s } = await setup();
  await m.createVm('vm-a');
  for (const id of [MISSING_VM_ID, 'nope', 'vm-ABCDEF012345', 'vm-0123456789abc', 'vm-a']) {
    expectError(await s.get(`/admin/api/vms/${id}`), 404, 'not_found', id);
  }
});
