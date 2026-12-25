// 场景测试：vm-lifecycle / 每台 VM 的接入凭据
// 依据：openspec/changes/p2-manager/specs/vm-lifecycle/spec.md「每台 VM 的接入凭据」，design.md 决策 8（凭据原文只交给
// provider.create，之后不再持有；create 失败时日志只记错误的类别），lifecycle.ts 文件头（vm_create_failed 只记 vmId 和错误的
// 类型名），tasks.md 7.1 的安全项（数据目录下任何文件含 WAL、日志、后台 API 的响应里都找不到原文；库里只有 SHA-256）。
//
// 本文件有"凭据不落盘"和补充的反例。"用销毁了的 VM 的凭据连接"要销毁接口和中转端握手，放第 9 组。
//
// 怎样等后台的 create 做完：
// - 成功的：之后发一次重启。lifecycle.ts 文件头写明每台 VM 的操作排进它自己的队列依次执行，重启排在 create 后面，
//   重启的响应回来时 create 已经结束；假接口记下的 restart 参数里有 create 存下的 providerData，顺带确认了这一点。
// - 失败的：等日志 vm_create_failed（收到日志时回调，不轮询；lifecycle.ts 文件头写明先标 createFailed 再记日志）。
// - 凭据在途时的状态用 hold 住 create 来看。
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { expectNotInDataDir } from '../sub-accounts/helpers.ts';
import { AGENT_TOKEN_RE, fakeOf, getVm, listVms, sha256Hex, waitCreateFailed } from './helpers.ts';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

const GOOD = { name: 'vm-a', cpuCount: 2, memoryMiB: 4096, diskGiB: 64 };
const TOKEN_PREFIX = 'deepsea_at_';

/** 凭据原文在数据目录、日志、给定的响应文本里都找不到（整串和去掉前缀的随机部分都查）。 */
function expectTokenNowhere(m: TestManager, token: string, texts: string[], label: string): void {
  const random = token.slice(TOKEN_PREFIX.length);
  for (const [what, needle] of [
    ['凭据整串', token],
    ['凭据去掉前缀的随机部分', random],
  ] as const) {
    expectNotInDataDir(m, needle, `${label}：${what}`);
    expect(
      m.logLines.some((l) => l.includes(needle)),
      `${label}：${what}出现在日志里`,
    ).toBe(false);
    texts.forEach((t, i) => expect(t.includes(needle), `${label}：${what}出现在第 ${i + 1} 个响应里`).toBe(false));
  }
}

/** 列表、详情的响应文本。 */
async function viewTexts(s: AdminClient, vmId: string): Promise<string[]> {
  return [(await s.get('/admin/api/vms')).text, (await s.get(`/admin/api/vms/${vmId}`)).text];
}

test('vm-lifecycle / 每台 VM 的接入凭据 / 凭据不落盘', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const fake = fakeOf(mgr);

  // 先 hold 住 create：凭据还在交给接口的途中时查一次
  const h = fake.hold('create');
  const created = await s.post('/admin/api/vms', GOOD);
  expect(created.status).toBe(201);
  const vmId = created.body.id as string;
  const call = await h.reached;
  const token = call.spec!.agentToken;
  expect(token).toMatch(AGENT_TOKEN_RE);
  expect(fake.agentToken(vmId)).toBe(token);

  // 库里只有 SHA-256
  expect(mgr.store.vms.get(vmId)?.agentTokenHash).toBe(sha256Hex(token));
  expectTokenNowhere(mgr, token, [created.text, ...(await viewTexts(s, vmId))], 'create 进行中');

  // 放行，再用排在后面的重启等 create 做完
  h.release();
  const restarted = await s.post(`/admin/api/vms/${vmId}/restart`);
  expect(restarted.status).toBe(200);
  expect(fake.calls.find((c) => c.method === 'restart')?.providerData).toEqual({ fakeVmId: vmId });

  expect(mgr.store.vms.get(vmId)?.agentTokenHash).toBe(sha256Hex(token));
  // 凭据的哈希也不出现在后台的响应里
  const texts = [restarted.text, ...(await viewTexts(s, vmId))];
  for (const t of texts) expect(t).not.toContain(sha256Hex(token));
  expectTokenNowhere(mgr, token, texts, 'create 完成后');
});

test('vm-lifecycle / 每台 VM 的接入凭据 / 凭据不落盘（两台 VM 的凭据不同）', async () => {
  mgr = await startTestManager();
  const a = await mgr.createVm('vm-a');
  const b = await mgr.createVm('vm-b');
  expect(a.agentToken).toMatch(AGENT_TOKEN_RE);
  expect(b.agentToken).toMatch(AGENT_TOKEN_RE);
  expect(a.agentToken).not.toBe(b.agentToken);
  expect(a.vmId).not.toBe(b.vmId);
  expect(mgr.store.vms.get(a.vmId)?.agentTokenHash).toBe(sha256Hex(a.agentToken));
  expect(mgr.store.vms.get(b.vmId)?.agentTokenHash).toBe(sha256Hex(b.agentToken));
});

test('vm-lifecycle / 每台 VM 的接入凭据 / 凭据不落盘（create 失败时日志只记错误的类别）', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const fake = fakeOf(mgr);
  fake.failNext('create');

  const { vmId, agentToken } = await mgr.createVm('vm-a');
  await waitCreateFailed(mgr, vmId);

  const vm = await getVm(s, vmId);
  expect(vm.state).toBe('creating');
  expect(vm.createFailed).toBe('provider_error');

  // 日志里有 vm_create_failed，带 vmId
  const entries = mgr.logs().filter((e) => e.event === 'vm_create_failed');
  expect(entries).toHaveLength(1);
  expect(entries[0]!.vmId).toBe(vmId);
  // 没有凭据原文，也没有 FakeProviderError 的 message（错误信息里可能带凭据或路径）
  const logText = mgr.logLines.join('\n');
  expect(logText).not.toContain('fake provider: create failed');
  expect(logText).not.toContain('create failed');
  const texts = [...(await viewTexts(s, vmId)), JSON.stringify(await listVms(s))];
  expectTokenNowhere(mgr, agentToken, texts, 'create 失败后');
});
