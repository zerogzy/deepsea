// vm-lifecycle 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架和 node 自带模块，不依赖管理端的 VM 实现。
import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import type { AdminClient, AdminHttpResponse, FakeProvider, TestManager } from '../../../../packages/test-kit/src/index.ts';

/** VM 的 ID 和接入凭据的格式（api-vms.ts 文件头、规格 vm-lifecycle「每台 VM 的接入凭据」）。 */
export const VM_ID_RE = /^vm-[0-9a-f]{12}$/;
export const AGENT_TOKEN_RE = /^deepsea_at_[A-Za-z0-9_-]{43}$/;
export const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** 格式对、但不存在的 VM ID。 */
export const MISSING_VM_ID = 'vm-000000000000';

/** VmView 的全部字段（api-vms.ts 文件头），按字母排序。 */
export const VM_VIEW_KEYS = [
  'assignedAt',
  'connectors',
  'cpuCount',
  'createFailed',
  'createdAt',
  'destroyedAt',
  'destroying',
  'diskGiB',
  'duplicateAccount',
  'health',
  'healthAt',
  'id',
  'lastSeenAt',
  'loginInvalid',
  'memoryMiB',
  'name',
  'online',
  'seedEjected',
  'state',
  'subAccountId',
  'subAccountName',
  // p3b-vm-access 决策 9：中转端版本、是否最新、最近一次升级
  'agentVersion',
  'upToDate',
  'upgrade',
].sort();

/** startTestManager 默认注入的是 test-kit 的假接口；句柄上的类型是 VmProvider，这里收窄。 */
export function fakeOf(m: TestManager): FakeProvider {
  const p = m.provider as Partial<FakeProvider>;
  if (typeof p.failNext !== 'function' || typeof p.hold !== 'function') throw new Error('fakeOf: 不是假的建 VM 接口');
  return m.provider as FakeProvider;
}

/** 断言是出错的响应 `{error, message, ...}`（admin/http.ts）。 */
export function expectError(res: AdminHttpResponse, status: number, error: string, label = ''): void {
  expect(res.status, `${label} 状态码（error=${String(res.body?.error)}）`).toBe(status);
  expect(res.body?.error, `${label} error`).toBe(error);
  expect(typeof res.body?.message, `${label} message`).toBe('string');
  expect((res.body?.message as string).length, `${label} message 不为空`).toBeGreaterThan(0);
}

/** GET /admin/api/vms/<ID>，断言 200，返回 VmView。 */
export async function getVm(s: AdminClient, vmId: string): Promise<any> {
  const res = await s.get(`/admin/api/vms/${vmId}`);
  expect(res.status, `GET vms/${vmId}`).toBe(200);
  return res.body;
}

/** GET /admin/api/vms，断言 200，返回 VmView 列表。 */
export async function listVms(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/vms');
  expect(res.status, 'GET vms').toBe(200);
  return res.body.vms as any[];
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/**
 * 等建 VM 失败的后续做完：lifecycle.ts 文件头写明失败时先标 createFailed，再记 vm_create_failed。
 * waitForLog 是收到日志时回调的（不是轮询）；之后的 GET 还要经过一整次 HTTP 往返。
 */
export async function waitCreateFailed(m: TestManager, vmId: string): Promise<void> {
  await m.waitForLog('vm_create_failed', (e) => e.vmId === vmId, 2_000);
}
