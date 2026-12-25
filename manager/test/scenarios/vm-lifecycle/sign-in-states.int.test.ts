// 场景测试：vm-lifecycle 里用到开始授权的场景
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md
//   「VM 的状态」的"状态一路前进"（creating → awaiting_auth → 授权成功 ready → 分配 assigned）、"已销毁的 VM 不能再操作"
//   （分配、重启、开始授权都 409 destroyed）；
//   「新建 VM」的"建 VM 失败"（201，state creating、createFailed provider_error；分配、开始授权 409 create_failed）；
//   「创建超时」的"15 分钟没连上"（createFailed timeout；开始授权 409 create_failed）。
// design.md 决策 8（中转端连上时 creating 转 awaiting_auth；建 VM 失败标 createFailed: provider_error；新建时用时钟定 15 分钟的
// 计时器，到时没连上标 createFailed: timeout；标了 createFailed 的接受连接但状态和标记不变；分配的检查顺序）、决策 12（管理端
// start 先查已销毁 → destroyed、createFailed → create_failed，再查在线）、决策 18（假的建 VM 接口 failNext、假时钟）。
//
// 已有的 create / assign / restart / destroy 测试覆盖了这几个场景里不涉及授权的部分；本文件补上授权的那一半，"建 VM 失败"
// "15 分钟没连上"里让中转端连上（标了 createFailed 的也接受连接），确认 create_failed 不是因为中转端不在线。
// 中转端用原始连接模拟，测试自己回 agent.signIn.*。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager, TestManagerOptions } from '../../../../packages/test-kit/src/index.ts';
import { RECORDED_LINK } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { createSubAccountAs, createVmAs } from '../helpers.ts';
import { answerSubmit, rawAgentFor, startWithRaw } from '../claude-sign-in/helpers.ts';
import { expectError, fakeOf, getVm, waitCreateFailed } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** 创建超时（规格「创建超时」：15 分钟）。 */
const CREATE_TIMEOUT_MS = 15 * 60_000;
const PASSWORD = 'deepsea-test-pass-1';

async function setup(opts: TestManagerOptions = {}): Promise<{ m: TestManager; s: AdminClient }> {
  const m = await startTestManager(opts);
  tm = m;
  return { m, s: await m.adminSession() };
}

function signInStart(s: AdminClient, vmId: string): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/sign-in/start`, {});
}

function assign(s: AdminClient, vmId: string, subAccountId: number): Promise<AdminHttpResponse> {
  return s.post(`/admin/api/vms/${vmId}/assign`, { subAccountId });
}

describe('vm-lifecycle / VM 的状态 / 状态一路前进', () => {
  test('新建 → 中转端连上 → 授权成功 → 分配：state 依次为 creating、awaiting_auth、ready、assigned', async () => {
    const { m, s } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    expect((await getVm(s, vmId)).state).toBe('creating');

    const A = await rawAgentFor(m, vmId, agentToken);
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');

    await startWithRaw(s, vmId, A, RECORDED_LINK);
    // 开始授权不改状态
    expect((await getVm(s, vmId)).state).toBe('awaiting_auth');
    const subP = s.post(`/admin/api/vms/${vmId}/sign-in/submit`, { code: 'AbCdEfGhIj#KlMnOpQrSt' });
    await answerSubmit(A, { ok: true });
    expect((await subP).status).toBe(200);
    expect((await getVm(s, vmId)).state).toBe('ready');

    const alice = await createSubAccountAs(s, 'alice', PASSWORD);
    expect((await assign(s, vmId, alice)).status).toBe(200);
    const v = await getVm(s, vmId);
    expect(v.state).toBe('assigned');
    expect(v.subAccountId).toBe(alice);
  });
});

describe('vm-lifecycle / VM 的状态 / 已销毁的 VM 不能再操作', () => {
  test('对 destroyed 的 VM 请求分配、重启、开始授权：都返回 409 destroyed', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    const { vmId } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);
    const d = await s.post(`/admin/api/vms/${vmId}/destroy`, { confirmName: 'vm-a' });
    expect(d.status, `destroy: error=${String(d.body?.error)}`).toBe(200);
    expect((await getVm(s, vmId)).state).toBe('destroyed');
    const alice = await createSubAccountAs(s, 'alice', PASSWORD);
    const restartsBefore = fake.count('restart', vmId);

    expectError(await assign(s, vmId, alice), 409, 'destroyed', '分配');
    expectError(await s.post(`/admin/api/vms/${vmId}/restart`), 409, 'destroyed', '重启');
    expectError(await signInStart(s, vmId), 409, 'destroyed', '开始授权');
    expect(fake.count('restart', vmId)).toBe(restartsBefore);
    expect((await getVm(s, vmId)).state).toBe('destroyed');
  });
});

describe('vm-lifecycle / 新建 VM / 建 VM 失败', () => {
  test('建 VM 的接口报错：返回 201，state 为 creating、createFailed 为 provider_error；中转端连上后，分配、开始授权都返回 409 create_failed', async () => {
    const { m, s } = await setup();
    const fake = fakeOf(m);
    fake.failNext('create');
    const res = await s.post('/admin/api/vms', { name: 'vm-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64 });
    expect(res.status).toBe(201);
    const vmId = res.body.id as string;
    await waitCreateFailed(m, vmId);
    let v = await getVm(s, vmId);
    expect(v.state).toBe('creating');
    expect(v.createFailed).toBe('provider_error');

    // 标了 createFailed 的也接受连接（决策 8）：让它在线，确认下面的 409 不是因为不在线
    const token = fake.agentToken(vmId);
    expect(token).toBeDefined();
    const A = await rawAgentFor(m, vmId, token!);
    expect((await getVm(s, vmId)).online).toBe(true);

    const alice = await createSubAccountAs(s, 'alice', PASSWORD);
    expectError(await assign(s, vmId, alice), 409, 'create_failed', '分配');
    expectError(await signInStart(s, vmId), 409, 'create_failed', '开始授权');
    // 没有发 agent.signIn.start 给中转端
    expect(A.frames.some((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.method === 'agent.signIn.start')).toBe(false);
    v = await getVm(s, vmId);
    expect(v.state).toBe('creating');
    expect(v.createFailed).toBe('provider_error');
  });
});

describe('vm-lifecycle / 创建超时 / 15 分钟没连上', () => {
  test('新建后 15 分钟（假时钟）中转端都没连上：createFailed 为 timeout；之后中转端连上，开始授权也返回 409 create_failed', async () => {
    const clock = createFakeClock();
    const { m, s } = await setup({ clock });
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');

    await clock.advanceAsync(CREATE_TIMEOUT_MS - 1);
    expect((await getVm(s, vmId)).createFailed).toBeNull();
    await clock.advanceAsync(1);
    let v = await getVm(s, vmId);
    expect(v.createFailed).toBe('timeout');
    expect(v.state).toBe('creating');

    expectError(await signInStart(s, vmId), 409, 'create_failed', '开始授权（不在线）');

    const A = await rawAgentFor(m, vmId, agentToken);
    v = await getVm(s, vmId);
    expect(v.online).toBe(true);
    // 标了 createFailed 的连上后状态和标记都不变
    expect(v.state).toBe('creating');
    expect(v.createFailed).toBe('timeout');
    expectError(await signInStart(s, vmId), 409, 'create_failed', '开始授权（在线）');
    expect(A.frames.some((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.method === 'agent.signIn.start')).toBe(false);
  });
});
