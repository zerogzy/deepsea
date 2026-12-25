// 场景测试：vm-lifecycle / 分配，以及 VM 的状态"不能分配还没就绪的 VM"
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「分配」「VM 的状态」，design.md 决策 8（分配在一个事务里依次检查），
// lifecycle.ts 文件头（检查顺序），api-vms.ts 文件头（POST vms/:id/assign 的状态码），tasks.md 7.1 的安全项
// （一个子账号只有一台未销毁的 VM、同时到达的两个分配只有一个成功、已分配的不能改给别人、给自己的那台再分配也是 409、
// 拒绝时什么都不改、停用和不存在的子账号不能分配、换票据时 vm 只给分给这个子账号的那台）。
//
// 本文件有"分配成功""子账号已经有一台""不能改给别人""停用的子账号""不能分配还没就绪的 VM"和补充的反例。
// "旧的销毁后再分一台"要销毁接口，放第 9 组；"状态一路前进""已销毁的 VM 不能再操作"放第 11 组。
// 就绪的 VM 用 markReady 造；awaiting_auth 要中转端连上（第 8 组），这里用 store 直接改状态造。
import { afterEach, expect, test } from 'vitest';
import { login, ticket } from '../../../../packages/client-core/src/account-api.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { ep } from '../sub-accounts/helpers.ts';
import { expectError, getVm, ISO_RE, MISSING_VM_ID } from './helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient; alice: number }> {
  mgr = await startTestManager();
  const alice = await mgr.createSubAccount('alice', PASSWORD);
  return { m: mgr, s: await mgr.adminSession(), alice };
}

/** 建一台 VM 并置为 ready。 */
async function readyVm(m: TestManager, name: string): Promise<string> {
  const { vmId } = await m.createVm(name);
  m.markReady(vmId);
  return vmId;
}

/** 子账号登录后换票据，返回 vm。 */
async function ticketVm(m: TestManager, username: string): Promise<{ name: string } | null> {
  const r = await login(ep(m), { username, password: PASSWORD });
  if (!r.ok) throw new Error(`${username} 登录失败：${r.status} ${r.error}`);
  const t = await ticket(ep(m), r.refreshToken);
  if (!t.ok) throw new Error(`${username} 换票据失败：${t.status} ${t.error}`);
  return t.vm;
}

/** VM 的 state 和 subAccountId。 */
async function stateOf(s: AdminClient, vmId: string): Promise<{ state: string; subAccountId: number | null }> {
  const v = await getVm(s, vmId);
  return { state: v.state, subAccountId: v.subAccountId };
}

test('vm-lifecycle / 分配 / 分配成功', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');

  const res = await m.assign(vmA, alice);
  expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
  expect(res.body).toMatchObject({ id: vmA, state: 'assigned', subAccountId: alice, subAccountName: 'alice' });
  expect(res.body.assignedAt).toMatch(ISO_RE);

  const v = await getVm(s, vmA);
  expect(v.state).toBe('assigned');
  expect(v.subAccountId).toBe(alice);
  expect(v.subAccountName).toBe('alice');

  // alice 换票据时 vm 为 {"name":"vm-a"}
  expect(await ticketVm(m, 'alice')).toEqual({ name: 'vm-a' });
});

test('vm-lifecycle / 分配 / 分配成功（别的子账号换票据看不到这台）', async () => {
  const { m, alice } = await setup();
  await m.createSubAccount('bob', PASSWORD);
  const vmA = await readyVm(m, 'vm-a');
  expect((await m.assign(vmA, alice)).status).toBe(200);
  expect(await ticketVm(m, 'bob')).toBeNull();
});

test('vm-lifecycle / 分配 / 子账号已经有一台', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');
  const vmB = await readyVm(m, 'vm-b');
  expect((await m.assign(vmA, alice)).status).toBe(200);

  expectError(await m.assign(vmB, alice), 409, 'already_has_vm');
  expect(await stateOf(s, vmB)).toEqual({ state: 'ready', subAccountId: null });
  // alice 的那台没变，换票据仍是 vm-a
  expect(await stateOf(s, vmA)).toEqual({ state: 'assigned', subAccountId: alice });
  expect(await ticketVm(m, 'alice')).toEqual({ name: 'vm-a' });
});

test('vm-lifecycle / 分配 / 子账号已经有一台（同一个子账号的两个分配请求同时到达，只有一个成功）', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');
  const vmB = await readyVm(m, 'vm-b');

  const [ra, rb] = await Promise.all([m.assign(vmA, alice), m.assign(vmB, alice)]);
  const statuses = [ra.status, rb.status].sort();
  expect(statuses).toEqual([200, 409]);
  const loser = ra.status === 409 ? ra : rb;
  expectError(loser, 409, 'already_has_vm');

  // 正好一台分给 alice，另一台仍是 ready
  const [winnerId, loserId] = ra.status === 200 ? [vmA, vmB] : [vmB, vmA];
  expect(await stateOf(s, winnerId)).toEqual({ state: 'assigned', subAccountId: alice });
  expect(await stateOf(s, loserId)).toEqual({ state: 'ready', subAccountId: null });
  expect(m.store.vms.list().filter((v) => v.assignedTo === alice)).toHaveLength(1);
});

test('vm-lifecycle / 分配 / 不能改给别人', async () => {
  const { m, s, alice } = await setup();
  const bob = await m.createSubAccount('bob', PASSWORD);
  const vmA = await readyVm(m, 'vm-a');
  expect((await m.assign(vmA, alice)).status).toBe(200);

  expectError(await m.assign(vmA, bob), 409, 'already_assigned');
  expect(await stateOf(s, vmA)).toEqual({ state: 'assigned', subAccountId: alice });
  expect(await ticketVm(m, 'alice')).toEqual({ name: 'vm-a' });
  expect(await ticketVm(m, 'bob')).toBeNull();
});

test('vm-lifecycle / 分配 / 不能改给别人（把分给 alice 的那台再分给 alice 也是 409）', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');
  const first = await m.assign(vmA, alice);
  expect(first.status).toBe(200);

  expectError(await m.assign(vmA, alice), 409, 'already_assigned');
  const v = await getVm(s, vmA);
  expect(v.state).toBe('assigned');
  expect(v.subAccountId).toBe(alice);
  // 分配时间没有被改写
  expect(v.assignedAt).toBe(first.body.assignedAt);
});

test('vm-lifecycle / 分配 / 停用的子账号', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');
  expect((await s.post(`/admin/api/sub-accounts/${alice}/disable`)).status).toBe(204);

  expectError(await m.assign(vmA, alice), 409, 'sub_account_disabled');
  expect(await stateOf(s, vmA)).toEqual({ state: 'ready', subAccountId: null });
});

test('vm-lifecycle / 分配 / 停用的子账号（不存在的子账号回 404 no_such_sub_account）', async () => {
  const { m, s, alice } = await setup();
  const vmA = await readyVm(m, 'vm-a');

  expectError(await m.assign(vmA, alice + 1000), 404, 'no_such_sub_account');
  expect(await stateOf(s, vmA)).toEqual({ state: 'ready', subAccountId: null });
});

test('vm-lifecycle / 分配 / 停用的子账号（subAccountId 不是正整数回 400 bad_request）', async () => {
  const { m, s } = await setup();
  const vmA = await readyVm(m, 'vm-a');

  const bodies: Array<[string, unknown]> = [
    ['0', { subAccountId: 0 }],
    ['负数', { subAccountId: -1 }],
    ['小数', { subAccountId: 1.5 }],
    ['字符串', { subAccountId: '1' }],
    ['null', { subAccountId: null }],
    ['缺失', {}],
  ];
  for (const [label, body] of bodies) {
    expectError(await s.post(`/admin/api/vms/${vmA}/assign`, body), 400, 'bad_request', label);
  }
  expect(await stateOf(s, vmA)).toEqual({ state: 'ready', subAccountId: null });
});

test('vm-lifecycle / 分配 / 分配成功（没有的 VM 和格式不对的 ID 回 404）', async () => {
  const { m, alice } = await setup();
  for (const id of [MISSING_VM_ID, 'nope']) {
    expectError(await m.assign(id, alice), 404, 'not_found', id);
  }
});

test('vm-lifecycle / VM 的状态 / 不能分配还没就绪的 VM', async () => {
  const { m, s, alice } = await setup();
  const { vmId } = await m.createVm('vm-a');
  m.store.vms.update(vmId, { state: 'awaiting_auth' });

  expectError(await m.assign(vmId, alice), 409, 'not_ready');
  expect(await stateOf(s, vmId)).toEqual({ state: 'awaiting_auth', subAccountId: null });
  expect(await ticketVm(m, 'alice')).toBeNull();
});

test('vm-lifecycle / VM 的状态 / 不能分配还没就绪的 VM（creating 的也不能分配）', async () => {
  const { m, s, alice } = await setup();
  const { vmId } = await m.createVm('vm-a');

  expectError(await m.assign(vmId, alice), 409, 'not_ready');
  expect(await stateOf(s, vmId)).toEqual({ state: 'creating', subAccountId: null });
});
