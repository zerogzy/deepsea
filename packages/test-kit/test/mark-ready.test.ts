// TestManager.markReady（第 1 轮审查 E8）：只接受还没授权完的 VM（creating、awaiting_auth），做和真实授权成功
// 一样的更新（state 为 ready、去掉 loginInvalid）；别的状态、不存在的 VM 抛错，不让测试把 VM 改到真实流程到不了的状态。
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../src/index.ts';
import type { TestManager } from '../src/index.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

test('creating：转为 ready，loginInvalid 为 false', async () => {
  tm = await startTestManager();
  const { vmId } = await tm.createVm('vm-a');
  expect(tm.store.vms.get(vmId)?.state).toBe('creating');
  tm.markReady(vmId);
  expect(tm.store.vms.get(vmId)).toMatchObject({ state: 'ready', loginInvalid: false });
});

test('awaiting_auth（标着登录失效）：转为 ready，去掉 loginInvalid', async () => {
  tm = await startTestManager();
  const { vmId } = await tm.createVm('vm-a');
  tm.store.vms.update(vmId, { state: 'awaiting_auth', loginInvalid: true });
  tm.markReady(vmId);
  expect(tm.store.vms.get(vmId)).toMatchObject({ state: 'ready', loginInvalid: false });
});

test('已经 ready、正在销毁、不存在的 VM：抛错，状态不变', async () => {
  tm = await startTestManager();
  const { vmId } = await tm.createVm('vm-a');
  tm.markReady(vmId);
  expect(() => tm!.markReady(vmId)).toThrow(/ready/);
  expect(tm.store.vms.get(vmId)?.state).toBe('ready');

  tm.store.vms.update(vmId, { state: 'awaiting_auth', destroying: true });
  expect(() => tm!.markReady(vmId)).toThrow(/destroying/);
  expect(tm.store.vms.get(vmId)?.state).toBe('awaiting_auth');

  expect(() => tm!.markReady('vm-0000000000ff')).toThrow(/no such vm/);
});
