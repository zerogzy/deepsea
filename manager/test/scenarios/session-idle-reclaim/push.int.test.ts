// 场景测试：session-idle-reclaim / 回收时长可以配置 / 连上时下发（以及"管理员修改设置时下发"的要求）；
// admin-console / 设置项 里回收时长立即生效的部分
// 依据：openspec/changes/p2-manager/specs/session-idle-reclaim/spec.md「回收时长可以配置」（管理端 SHALL 在中转端连上时
// 和管理员修改设置时，用 agent.setReclaim 下发后台设置的两项时长）；specs/admin-console/spec.md「设置项」（监听和证书
// 以外的设置立即生效）；design.md 决策 7（回收时长改了立即用 agent.setReclaim 发给所有在线的中转端）、决策 9（cid 为 mgr，
// 参数 {idleMs, unattendedMs}，结果 {}）；manager/src/agent-ops/reclaim.ts 文件头（失败只记 reclaim_push_failed、不重试，
// 成功记 reclaim_pushed，日志只有 vmId、两个时长和结果类别）；manager/src/admin/api-settings.ts 文件头（PUT settings）。
//
// 中转端多数用原始连接（tm.connectAgent，传 answerSetReclaim: false 关掉测试工具默认的代回）模拟，
// 测试自己读 agent.setReclaim、自己回，能精确看到参数和次数；
// "连上时下发"另有一个用真实中转端（startTestAgent）的用例：中转端自己配置的空闲时长很长，后台设置很短，
// 会话照后台设置的时长休眠，说明中转端收到并采用了下发的值。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startTestAgent, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, ConnectOptions, ReceivedFrame, TestAgent, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { createVmAs, isRequest, isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVmAs, waitLogCount } from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
/** 规格的默认等待上限（24 小时）。 */
const DEFAULT_UNATTENDED_MS = 86_400_000;
/** 断言"没有再下发"时观察的时长。 */
const QUIET_MS = 300;

let tm: TestManager | undefined;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await tm?.stop();
  tm = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient }> {
  const m = await startTestManager();
  tm = m;
  return { m, s: await m.adminSession() };
}

/** 原始连接不让测试工具代回 agent.setReclaim，由测试自己读、自己回。 */
const RAW_RECLAIM: ConnectOptions = { answerSetReclaim: false };

const isSetReclaim = (f: ReceivedFrame): boolean => isRequest(f) && f.method === 'agent.setReclaim';

/** 管理员改设置，断言 200。 */
async function putSettings(s: AdminClient, body: Record<string, unknown>): Promise<void> {
  const res = await s.put('/admin/api/settings', body);
  expect(res.status, `error=${String(res.body?.error)} field=${String(res.body?.field)}`).toBe(200);
}

/** 建一台 ready 的 VM，用原始连接接上它的中转端。 */
async function rawAgent(m: TestManager, s: AdminClient, name: string): Promise<{ vmId: string; agentToken: string; A: TestConnection }> {
  const { vmId, agentToken } = await createVmAs(m, s, name);
  m.markReady(vmId);
  const A = await mustConnectAgent(m, agentToken, RAW_RECLAIM);
  return { vmId, agentToken, A };
}

/** 等中转端收到一个 agent.setReclaim，断言 cid 为 mgr、参数为给定值，回 {}。 */
async function expectPush(A: TestConnection, params: { idleMs: number; unattendedMs: number }): Promise<ReceivedFrame> {
  const req = await A.next(isSetReclaim);
  expect(req.cid).toBe(RESERVED_CID);
  expect(req.params).toEqual(params);
  A.send({ ch: 'rpc', id: req.id, result: {} });
  return req;
}

/** 日志条目里出现的全部值（日志字段名不是规格的一部分，只断言值出现过）。 */
const valuesOf = (e: Record<string, unknown>): unknown[] => Object.values(e);

describe('session-idle-reclaim / 回收时长可以配置 / 连上时下发', () => {
  test('后台设置的空闲时长为 5 分钟：中转端连上后，管理端以 cid mgr 发出一次 agent.setReclaim，idleMs 为 300000、unattendedMs 为后台设置的等待上限；回 {} 后记 reclaim_pushed', async () => {
    const { m, s } = await setup();
    await putSettings(s, { 'reclaim.idleMs': 300_000 });
    const got = await s.get('/admin/api/settings');
    expect(got.status).toBe(200);
    expect(got.body.settings['reclaim.idleMs']).toBe(300_000);
    expect(got.body.settings['reclaim.unattendedMs']).toBe(DEFAULT_UNATTENDED_MS);

    const { vmId, agentToken, A } = await rawAgent(m, s, 'vm-a');
    await expectPush(A, { idleMs: 300_000, unattendedMs: DEFAULT_UNATTENDED_MS });
    const log = await m.waitForLog('reclaim_pushed', (e) => e.vmId === vmId);
    expect(valuesOf(log)).toContain(300_000);
    expect(valuesOf(log)).toContain(DEFAULT_UNATTENDED_MS);

    // 只发一次
    await A.expectNoFrame(isSetReclaim, QUIET_MS);
    expect(A.frames.filter(isSetReclaim)).toHaveLength(1);
    expect(A.isOpen).toBe(true);
    // 接入凭据原文不进日志
    expect(m.logLines.some((l) => l.includes(agentToken))).toBe(false);
  });

  test('断开后重新连上：再下发一次当前的设置', async () => {
    const { m, s } = await setup();
    await putSettings(s, { 'reclaim.idleMs': 300_000, 'reclaim.unattendedMs': 7_200_000 });
    const { vmId, agentToken, A } = await rawAgent(m, s, 'vm-a');
    await expectPush(A, { idleMs: 300_000, unattendedMs: 7_200_000 });
    await m.waitForLog('reclaim_pushed', (e) => e.vmId === vmId);
    await A.close();
    await m.waitForLog('agent_offline', (e) => e.agentId === vmId);

    const A2 = await mustConnectAgent(m, agentToken, RAW_RECLAIM);
    await expectPush(A2, { idleMs: 300_000, unattendedMs: 7_200_000 });
    await waitLogCount(m, 'reclaim_pushed', 2);
  });

  test('真实中转端：中转端自己配置的空闲时长 10 分钟，后台设置 1 秒；连上后会话照 1 秒休眠（reason 为 idle），说明中转端采用了下发的值', async () => {
    const IDLE = 1000;
    const ARRIVAL_SLACK_MS = 10;
    const { m, s } = await setup();
    await putSettings(s, { 'reclaim.idleMs': IDLE });
    const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const pushed = m.waitForLog('reclaim_pushed', (e) => e.vmId === x.vmId);
    const agent = await startTestAgent(m.agentTarget(x.agentToken), { claude: loadRecording('resume-1'), reclaim: { idleMs: 600_000 } });
    agents.push(agent);
    expect(valuesOf(await pushed)).toContain(IDLE);

    const alice = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));
    const times: number[] = [];
    alice.ws.on('message', () => {
      times[alice.frames.length - 1] = Date.now();
    });
    const call = async (id: string, method: string, params: unknown): Promise<any> => {
      sendRpc(alice, id, method, params);
      const res = await alice.next(isResponse(id));
      expect(res.error, `${method} failed: ${JSON.stringify(res.error)}`).toBeUndefined();
      return res.result;
    };
    const { sid } = await call('o1', 'session.open', {});
    expect(await call('s1', 'session.subscribe', { sid, afterSeq: 0 })).toEqual({});
    expect(
      await call('m1', 'session.send', { sid, message: { type: 'user', message: { role: 'user', content: 'remember 42' }, parent_tool_use_id: null } }),
    ).toEqual({});

    const isEv = (f: ReceivedFrame): boolean => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;
    const dormantFrame = await alice.next((f) => isEv(f) && f.msg?.type === 'deepsea_session_state' && f.msg?.state === 'dormant', 5000);
    expect(dormantFrame.msg).toEqual({ type: 'deepsea_session_state', state: 'dormant', reason: 'idle' });
    const idx = alice.frames.indexOf(dormantFrame);
    const before = alice.frames.slice(0, idx).filter(isEv);
    // 前提：第一轮结束了，结束前没有休眠过
    expect(before.some((f) => f.msg?.type === 'result')).toBe(true);
    const lastIdx = alice.frames.lastIndexOf(before.at(-1));
    expect(times[idx]! - times[lastIdx]!).toBeGreaterThanOrEqual(IDLE - ARRIVAL_SLACK_MS);
    expect(agent.claudes).toHaveLength(1);
    for (const p of agent.claudes) expect(p.errors).toEqual([]);
  });
});

describe('session-idle-reclaim / 回收时长可以配置 / 管理员修改设置时下发（admin-console / 设置项：立即生效）', () => {
  test('两台中转端在线：管理员改 reclaim.idleMs，两台各收到一次新值；再改 reclaim.unattendedMs，两台各收到两项的当前值', async () => {
    const { m, s } = await setup();
    const a = await rawAgent(m, s, 'vm-a');
    const b = await rawAgent(m, s, 'vm-b');
    const initial = { idleMs: 1_800_000, unattendedMs: DEFAULT_UNATTENDED_MS };
    await expectPush(a.A, initial);
    await expectPush(b.A, initial);
    await waitLogCount(m, 'reclaim_pushed', 2);

    await putSettings(s, { 'reclaim.idleMs': 120_000 });
    await expectPush(a.A, { idleMs: 120_000, unattendedMs: DEFAULT_UNATTENDED_MS });
    await expectPush(b.A, { idleMs: 120_000, unattendedMs: DEFAULT_UNATTENDED_MS });
    await waitLogCount(m, 'reclaim_pushed', 4);

    await putSettings(s, { 'reclaim.unattendedMs': 3_600_000 });
    await expectPush(a.A, { idleMs: 120_000, unattendedMs: 3_600_000 });
    await expectPush(b.A, { idleMs: 120_000, unattendedMs: 3_600_000 });
    await waitLogCount(m, 'reclaim_pushed', 6);

    await a.A.expectNoFrame(isSetReclaim, QUIET_MS);
    await b.A.expectNoFrame(isSetReclaim, 0);
  });

  test('改别的立即生效的设置（审计保留天数）不下发；回收时长不合规时 400 bad_setting，也不下发', async () => {
    const { m, s } = await setup();
    const { A } = await rawAgent(m, s, 'vm-a');
    await expectPush(A, { idleMs: 1_800_000, unattendedMs: DEFAULT_UNATTENDED_MS });

    await putSettings(s, { 'audit.retentionDays': 30 });
    const bad = await s.put('/admin/api/settings', { 'reclaim.idleMs': -1 });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('bad_setting');
    expect(bad.body.field).toBe('reclaim.idleMs');
    await A.expectNoFrame(isSetReclaim, QUIET_MS);
    expect(A.frames.filter(isSetReclaim)).toHaveLength(1);
  });

  test('补充：中转端回错误时管理端记 reclaim_push_failed，不断开连接；之后改设置照常下发', async () => {
    const { m, s } = await setup();
    const { vmId, A } = await rawAgent(m, s, 'vm-a');
    const req = await A.next(isSetReclaim);
    A.send({ ch: 'rpc', id: req.id, error: { code: 'BAD_REQUEST', message: 'bad reclaim' } });
    const failed = await m.waitForLog('reclaim_push_failed', (e) => e.vmId === vmId);
    expect(valuesOf(failed)).toContain(1_800_000);
    expect(m.logs().some((e) => e.event === 'reclaim_pushed')).toBe(false);

    // 不重试，连接还在
    await A.expectNoFrame(isSetReclaim, QUIET_MS);
    expect(A.isOpen).toBe(true);
    await putSettings(s, { 'reclaim.idleMs': 60_000 });
    await expectPush(A, { idleMs: 60_000, unattendedMs: DEFAULT_UNATTENDED_MS });
    await m.waitForLog('reclaim_pushed', (e) => e.vmId === vmId);
  });
});
