// vm-health（管理端这一侧）场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、协议包和录制，不依赖健康轮询的实现。
//
// 健康信息由测试站在中转端的位置回：原始连接 connectAgent(token, { answerHealth: false })，测试自己读 agent.health、回结果；
// 管理端的时钟用假时钟（packages/test-kit/src/fake-clock.ts），每 60 秒一次的轮询靠 advanceAsync 推进。
// 账号信息从真实录制 auth-status / auth-status-logged-out 的输出派生（authFromRecording），不手写。
import { RESERVED_CID } from '@deepsea/protocol';
import type { AgentHealth, HealthAuth } from '@deepsea/protocol';
import { expect } from 'vitest';
import { EMPTY_HEALTH, loadCliRecording } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, ReceivedFrame, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isRequest, mustConnectAgent } from '../helpers.ts';

/** 管理端取健康信息的间隔（规格「健康信息」）。 */
export const POLL_MS = 60_000;
/** 等管理端处理完一次回应（存进数据库）的期限。 */
export const APPLY_DEADLINE_MS = 3000;
/** 规格「检测 claude.ai 连接器」里的提示原话。 */
export const CONNECTORS_MESSAGE = '这个订阅账号接了 claude.ai 连接器，子账号能用到，请到 claude.ai 断开';

/**
 * 从命令行录制的输出派生 auth：把 out 行拼成 JSON，取规格「健康信息」列出的八项（录制里没有的为 null）。
 * auth-status 是开发 VM 上已登录的真实输出（脱敏后），auth-status-logged-out 是没登录时的（以 1 退出，但 JSON 照常打出）。
 */
export function authFromRecording(name: 'auth-status' | 'auth-status-logged-out'): HealthAuth {
  const script = loadCliRecording(name);
  const o = JSON.parse(
    script.lines
      .filter((l) => l.dir === 'out')
      .map((l) => l.line)
      .join('\n'),
  ) as Record<string, unknown>;
  const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  if (typeof o.loggedIn !== 'boolean') throw new Error(`${name}: no loggedIn`);
  return {
    loggedIn: o.loggedIn,
    authMethod: s(o.authMethod),
    email: s(o.email),
    orgId: s(o.orgId),
    orgName: s(o.orgName),
    subscriptionType: s(o.subscriptionType),
    planTier: s(o.planTier),
    loginExpiresAt: s(o.loginExpiresAt),
  };
}

/** 一份健康信息：EMPTY_HEALTH 上覆盖给定的几项。 */
export function healthWith(patch: Partial<AgentHealth>): AgentHealth {
  return { ...EMPTY_HEALTH, claudeVersion: '2.1.330 (Claude Code)', disk: { totalBytes: 64e9, freeBytes: 32e9 }, memory: { totalBytes: 4e9, availableBytes: 2e9 }, ...patch };
}

export const loggedIn = (): AgentHealth => healthWith({ auth: authFromRecording('auth-status') });
export const loggedOut = (): AgentHealth => healthWith({ auth: authFromRecording('auth-status-logged-out') });

export const isHealthRequest = (f: ReceivedFrame): boolean => isRequest(f) && (f as any).method === 'agent.health';

/** 用原始连接接上中转端（测试自己回 agent.health），等管理端登记上线。 */
export async function rawAgentNoHealth(m: TestManager, vmId: string, agentToken: string): Promise<TestConnection> {
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  const A = await mustConnectAgent(m, agentToken, { answerHealth: false });
  await online;
  return A;
}

/** 原始中转端收下一条 agent.health（断言 cid 为 mgr、参数为空），回给定的健康信息。 */
export async function answerHealth(A: TestConnection, h: AgentHealth): Promise<ReceivedFrame> {
  const req = await A.next(isHealthRequest, APPLY_DEADLINE_MS);
  expect(req.cid).toBe(RESERVED_CID);
  expect(req.params ?? {}).toEqual({});
  A.send({ ch: 'rpc', id: req.id, result: h });
  return req;
}

export async function getVm(s: AdminClient, vmId: string): Promise<any> {
  const res = await s.get(`/admin/api/vms/${vmId}`);
  expect(res.status, `GET vms/${vmId}: error=${String(res.body?.error)}`).toBe(200);
  return res.body;
}

/** 未处理的告警（新的在前）。 */
export async function unresolvedAlerts(s: AdminClient): Promise<any[]> {
  const res = await s.get('/admin/api/alerts?unresolved=1');
  expect(res.status).toBe(200);
  return res.body.alerts as any[];
}

/** 轮询 GET vms/:id，直到 cond 成立，返回那次的 VM。 */
export async function waitVm(s: AdminClient, vmId: string, cond: (vm: any) => boolean, what: string, timeoutMs = APPLY_DEADLINE_MS): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const vm = await getVm(s, vmId);
    if (cond(vm)) return vm;
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms: ${JSON.stringify(vm)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * 时钟前进 60 秒，原始中转端回这一次的 agent.health，等管理端存下（healthAt 是这一刻）。返回存下后的 VM。
 */
export async function pollOnce(clock: FakeClock, A: TestConnection, s: AdminClient, vmId: string, h: AgentHealth): Promise<any> {
  await clock.advanceAsync(POLL_MS);
  await answerHealth(A, h);
  const at = new Date(clock.now()).toISOString();
  return waitVm(s, vmId, (vm) => vm.healthAt === at, `health of ${vmId} stored at ${at}`);
}
