// 场景测试：vm-lifecycle / 重启 VM
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「重启 VM」，design.md 决策 8（重启调 provider.restart，不要求在线；
// 已销毁、标了 createFailed 的都回 409），lifecycle.ts 文件头（restart 失败回 restart_failed，日志只记错误的类型名），
// api-vms.ts 文件头（POST vms/:id/restart → 200 VmView；404；409 destroyed / create_failed；502 restart_failed）。
//
// 已销毁的 VM 用 store 直接改状态造出来（销毁接口在第 9 组）。建 VM 失败的，等日志 vm_create_failed（见 helpers.ts）。
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { expectError, fakeOf, getVm, MISSING_VM_ID, waitCreateFailed } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient }> {
  mgr = await startTestManager();
  return { m: mgr, s: await mgr.adminSession() };
}

/** 建一台分给 alice 的 VM。 */
async function assignedVm(m: TestManager): Promise<{ vmId: string; alice: number }> {
  const alice = await m.createSubAccount('alice', PASSWORD);
  const { vmId } = await m.createVm('vm-a');
  m.markReady(vmId);
  const res = await m.assign(vmId, alice);
  expect(res.status, `分配（error=${String(res.body?.error)}）`).toBe(200);
  return { vmId, alice };
}

test('vm-lifecycle / 重启 VM / 重启', async () => {
  const { m, s } = await setup();
  const { vmId, alice } = await assignedVm(m);
  const fake = fakeOf(m);

  const res = await s.post(`/admin/api/vms/${vmId}/restart`);
  expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
  expect(res.body).toMatchObject({ id: vmId, state: 'assigned', subAccountId: alice });
  // 重启的接口被调用一次，传回 create 存下的 providerData
  expect(fake.count('restart', vmId)).toBe(1);
  expect(fake.calls.find((c) => c.method === 'restart')?.providerData).toEqual({ fakeVmId: vmId });

  const v = await getVm(s, vmId);
  expect(v.state).toBe('assigned');
  expect(v.subAccountId).toBe(alice);
});

test('vm-lifecycle / 重启 VM / 重启（重启的接口报错回 502 restart_failed，状态不变）', async () => {
  const { m, s } = await setup();
  const { vmId, alice } = await assignedVm(m);
  const fake = fakeOf(m);
  fake.failNext('restart');

  expectError(await s.post(`/admin/api/vms/${vmId}/restart`), 502, 'restart_failed');
  expect(fake.count('restart', vmId)).toBe(1);
  const v = await getVm(s, vmId);
  expect(v.state).toBe('assigned');
  expect(v.subAccountId).toBe(alice);
  // 日志只记错误的类型名，不记错误信息
  expect(m.logLines.join('\n')).not.toContain('fake provider: restart failed');

  // 再重启一次照常成功
  expect((await s.post(`/admin/api/vms/${vmId}/restart`)).status).toBe(200);
  expect(fake.count('restart', vmId)).toBe(2);
});

test('vm-lifecycle / 重启 VM / 重启（建 VM 失败的回 409 create_failed）', async () => {
  const { m, s } = await setup();
  const fake = fakeOf(m);
  fake.failNext('create');
  const { vmId } = await m.createVm('vm-a');
  await waitCreateFailed(m, vmId);

  expectError(await s.post(`/admin/api/vms/${vmId}/restart`), 409, 'create_failed');
  expect(fake.count('restart')).toBe(0);
  const v = await getVm(s, vmId);
  expect(v.state).toBe('creating');
  expect(v.createFailed).toBe('provider_error');
});

test('vm-lifecycle / 重启 VM / 重启（已销毁的回 409 destroyed）', async () => {
  const { m, s } = await setup();
  const fake = fakeOf(m);
  const { vmId } = await m.createVm('vm-a');
  m.store.vms.update(vmId, { state: 'destroyed', destroyedAt: Date.now(), agentTokenHash: null });

  expectError(await s.post(`/admin/api/vms/${vmId}/restart`), 409, 'destroyed');
  expect(fake.count('restart')).toBe(0);
  expect((await getVm(s, vmId)).state).toBe('destroyed');
});

test('vm-lifecycle / 重启 VM / 重启（没有的 VM 和格式不对的 ID 回 404）', async () => {
  const { m, s } = await setup();
  // 先建一台，确认不会把别的 ID 当成它
  await m.createVm('vm-a');
  for (const id of [MISSING_VM_ID, 'nope']) {
    expectError(await s.post(`/admin/api/vms/${id}/restart`), 404, 'not_found', id);
  }
  expect(fakeOf(m).count('restart')).toBe(0);
});
