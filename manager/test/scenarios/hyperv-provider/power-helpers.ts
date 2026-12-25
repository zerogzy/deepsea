// hyperv-provider 第 11 组（自动开机、和 Hyper-V 核对）的场景测试共用的小工具（不是测试文件）。
//
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「已分配的 VM 被关机后自动开机」「和 Hyper-V 对不上时只告警」；
// design.md 决策 4。
//
// 管理端用假时钟（startHvEnv({clock})）：自动开机每 AUTO_START_CHECK_MS、核对每 RECONCILE_MS 由时钟推进触发。
// VM 走真实流程做成 ready：后台 API 建 VM → 用 seed 里的接入凭据连中转端入口（转为 awaiting_auth、弹出 seed、去掉创建超时）
// → markReady（跳过真实授权，进程内的测试句柄）→ 需要时经后台 API 分配给子账号。
// 中转端离线：断开连接、等 agent_offline（管理端断开时把 lastSeenAt 写回数据库）。
import { expect } from 'vitest';
import type { AdminClient, FakeClock, FakeHyperV, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { mustConnectAgent, sleep } from '../helpers.ts';
import { createVmApi, createVmCall, readSeed, vmNameOf, waitCreated } from './helpers.ts';
import type { HvEnv } from './helpers.ts';

/**
 * 用例期限：每个用例起一个测试管理端、登录后台和建子账号（scrypt），建两台 VM、连几次中转端，再推进几十次假时钟。
 * 宿主机忙时比第 8 组的 15 秒长；单步等待另有自己的期限。
 */
export const POWER_TEST_TIMEOUT_MS = 40_000;
/** 推进假时钟之后，等管理端那边的异步处理（调 Hyper-V、写审计、记告警）走完的期限（真实时间）。 */
export const SETTLE_MS = 3_000;
/** 断言"没有调用"之前多等的真实时间：足够让推进时到期的检查里排着的异步调用走到 Hyper-V。 */
export const NO_CALL_GRACE_MS = 300;
const POLL_MS = 10;

export const SUB_PASSWORD = 'deepsea-test-pass-1';

/** 轮询直到 check 为真，超过期限报错（真实时间）。 */
export async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = SETTLE_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`${timeoutMs} ms 内没有等到：${what}`);
    await sleep(POLL_MS);
  }
}

/** 把假时钟推进 ms，每次一步（默认 60 秒），每一步里到期的计时器都执行完、让出事件循环。 */
export async function advance(clock: FakeClock, ms: number, step = 60_000): Promise<void> {
  let left = ms;
  while (left > 0) {
    const d = Math.min(step, left);
    await clock.advanceAsync(d);
    left -= d;
  }
}

const logCount = (m: TestManager, event: string, vmId: string): number =>
  m.logs().filter((e) => e.event === event && e.agentId === vmId).length;

/** 用接入凭据连上中转端，等管理端记下 agent_online。 */
export async function agentUp(m: TestManager, token: string, vmId: string): Promise<TestConnection> {
  const before = logCount(m, 'agent_online', vmId);
  const conn = await mustConnectAgent(m, token);
  await until(`${vmId} 的 agent_online`, () => logCount(m, 'agent_online', vmId) > before);
  return conn;
}

/** 断开中转端，等管理端记下 agent_offline（断开时 lastSeenAt 写回数据库）。 */
export async function agentDown(m: TestManager, conn: TestConnection, vmId: string): Promise<void> {
  const before = logCount(m, 'agent_offline', vmId);
  await conn.close();
  await until(`${vmId} 的 agent_offline`, () => logCount(m, 'agent_offline', vmId) > before);
}

export interface UpVm {
  vmId: string;
  /** Hyper-V 上的名字 deepsea-<vmId>。 */
  hvName: string;
  /** seed 里的接入凭据。 */
  token: string;
}

/**
 * 经后台 API 建一台 VM，等建好，用 seed 里的接入凭据连一次中转端（转为 awaiting_auth），markReady 成 ready，再断开。
 * 返回时中转端离线，VM 在 Hyper-V 上是 Running。
 */
export async function readyVm(env: HvEnv, displayName: string): Promise<UpVm> {
  const { m, s, hv } = env;
  const vmId = await createVmApi(s, displayName);
  await waitCreated(m, vmId);
  const hvName = vmNameOf(vmId);
  const { token } = readSeed(createVmCall(hv, hvName).params['seedPath']);
  const conn = await agentUp(m, token, vmId);
  await until(`${vmId} 转为 awaiting_auth`, () => m.store.vms.get(vmId)?.state === 'awaiting_auth');
  m.markReady(vmId);
  await agentDown(m, conn, vmId);
  expect(m.store.vms.get(vmId)?.state, `${vmId} 的状态`).toBe('ready');
  expect(hv.vm(hvName)?.state, `${hvName} 在 Hyper-V 上的状态`).toBe('Running');
  return { vmId, hvName, token };
}

/** readyVm 之后经后台 API 建一个子账号（一个子账号只能分一台），把 VM 分配给它，断言 200、状态变成 assigned。 */
export async function assignedVm(env: HvEnv, displayName: string, username: string): Promise<UpVm> {
  const vm = await readyVm(env, displayName);
  const subId = await env.m.createSubAccount(username, SUB_PASSWORD);
  const r = await env.m.assign(vm.vmId, subId);
  expect(r.status, `分配 ${vm.vmId}（error=${String(r.body?.error)}）`).toBe(200);
  expect(env.m.store.vms.get(vm.vmId)?.state, `${vm.vmId} 分配后的状态`).toBe('assigned');
  return vm;
}

/** hv.calls 里对这个名字的 startVm 调用次数。 */
export const startCount = (hv: FakeHyperV, hvName: string): number =>
  hv.calls.filter((c) => c.op === 'startVm' && c.params['name'] === hvName).length;

/** hv.calls 里对这个名字做的、会改掉或删掉 VM 的调用（核对不该有）。 */
export const destructiveCalls = (hv: FakeHyperV, hvName: string): string[] =>
  hv.calls.filter((c) => c.params['name'] === hvName && ['removeVm', 'stopVm', 'restartVm', 'startVm'].includes(c.op)).map((c) => c.op);

/** GET /admin/api/alerts，断言 200，返回全部告警（含已处理的）。 */
export async function alertList(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/alerts');
  expect(res.status, `GET /admin/api/alerts（error=${String(res.body?.error)}）`).toBe(200);
  return res.body.alerts as any[];
}

/** 轮询告警列表，直到 pred 成立，返回那时的列表。 */
export async function waitAlerts(s: AdminClient, pred: (alerts: any[]) => boolean, what: string): Promise<any[]> {
  let last: any[] = [];
  try {
    await until(`告警：${what}`, async () => {
      last = await alertList(s);
      return pred(last);
    });
  } catch (err) {
    throw new Error(`${(err as Error).message}（现有告警：${JSON.stringify(last.map((a) => [a.kind, a.vmId]))}）`);
  }
  return last;
}
