// 场景测试：vm-health（管理端这一侧）/ 健康信息只给管理员看
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md「健康信息只给管理员看」的"使用端收不到健康信息""换票据的响应"。
// design.md 决策 13（这些信息只经 mgr 通道到管理端，后台之外没有出口）、决策 9（agent.* 只由管理端以 cid mgr 发，使用端发来的
// agent.* 按 wire-protocol 拒绝）；tasks.md 12.1 清单第 4、5 项：
//   4. 管理端取健康信息期间，同一台 VM 的使用端连接收到的帧里找不到 email、orgName、额度百分比；换票据的响应只有 ticket、
//      expiresInMs、vm.name；
//   5. 健康信息只经后台 GET vms、GET vms/:id 返回（要管理员会话），子账号的 HTTPS API 不返回它。
//
// 中转端用原始连接，自动回一份带账号信息和额度的健康信息（answerHealth）；管理端用假时钟，前进 60 秒触发一次取健康信息。
// 额度百分比用不会碰巧出现在别处的数（42.4242、10.1357）。
import type { AgentHealth } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { clientRaw, jsonOf } from '../sub-accounts/helpers.ts';
import { isResponse, mustConnectAgent, mustConnectClient, sendRpc, subWithVmAs, within } from '../helpers.ts';
import { APPLY_DEADLINE_MS, authFromRecording, getVm, healthWith, POLL_MS, waitVm } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const PASSWORD = 'deepsea-test-pass-1';
const FIVE_HOUR = 42.4242;
const SEVEN_DAY = 10.1357;

/** 带账号信息（录制 auth-status 派生）、额度和连接器的健康信息。 */
function secretHealth(): AgentHealth {
  return healthWith({
    auth: authFromRecording('auth-status'),
    connectors: ['claude.ai DeepSea Test Docs'],
    connectorsCheckedAt: '2026-12-24T00:00:00.000Z',
    quota: { fiveHour: { percent: FIVE_HOUR, resetsAt: '2026-12-24T05:00:00.000Z' }, sevenDay: { percent: SEVEN_DAY, resetsAt: '2026-12-30T07:00:00.000Z' } },
    quotaError: null,
    quotaCheckedAt: '2026-12-24T00:00:00.000Z',
  });
}

/** 文本里找不到的东西：email、orgName、orgId、两个额度百分比、连接器名。 */
function needles(): Array<[string, string]> {
  const auth = authFromRecording('auth-status');
  // 前提：录制里确实有这几项
  expect(auth.email).toBe('moor-test@example.invalid');
  expect(auth.orgName).toBe('Moor Test Org');
  return [
    ['email', auth.email!],
    ['orgName', auth.orgName!],
    ['orgId', auth.orgId!],
    ['5 小时额度百分比', String(FIVE_HOUR)],
    ['每周额度百分比', String(SEVEN_DAY)],
    ['连接器名', 'claude.ai DeepSea Test Docs'],
  ];
}

function expectNothingIn(text: string, where: string): void {
  for (const [what, needle] of needles()) expect(text.includes(needle), `${what}出现在${where}里`).toBe(false);
}

interface Env {
  m: TestManager;
  s: AdminClient;
  clock: FakeClock;
  vmId: string;
  A: TestConnection;
}

/** 建子账号 alice 和分给她的 VM，原始中转端连上（自动回 secretHealth）。 */
async function setup(): Promise<Env> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock });
  tm = m;
  const s = await m.adminSession();
  const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
  const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
  const A = await mustConnectAgent(m, agentToken, { answerHealth: secretHealth() });
  await online;
  return { m, s, clock, vmId, A };
}

/** 前进 60 秒，等管理端取到并存下健康信息。 */
async function pollStored(e: Env): Promise<void> {
  const before = e.A.answeredHealth.length;
  await e.clock.advanceAsync(POLL_MS);
  await waitVm(e.s, e.vmId, (vm) => vm.healthAt === new Date(e.clock.now()).toISOString(), 'health stored');
  expect(e.A.answeredHealth.length).toBe(before + 1);
  // 前提：后台确实拿到了这些信息
  const vm = await getVm(e.s, e.vmId);
  expect(vm.health.auth.email).toBe('moor-test@example.invalid');
  expect(vm.health.quota.fiveHour.percent).toBe(FIVE_HOUR);
}

/** 使用端发一条 exec，原始中转端回它，等使用端收到响应。 */
async function execRoundTrip(C: TestConnection, A: TestConnection, id: string): Promise<void> {
  sendRpc(C, id, 'exec', { command: 'true' });
  const req = await A.next((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && f.method === 'exec', APPLY_DEADLINE_MS);
  A.send({ ch: 'rpc', id: req.id, result: { exitCode: 0, signal: null, stdout: '', stderr: '', timedOut: false, truncated: false } });
  const res = await C.next(isResponse(id), APPLY_DEADLINE_MS);
  expect(res.error, JSON.stringify(res.error)).toBeUndefined();
}

describe('vm-health / 健康信息只给管理员看 / 使用端收不到健康信息', () => {
  test('VM 有使用端连着，管理端取了一次健康信息：使用端这期间收到的帧里找不到 email、orgName、额度百分比', async () => {
    const e = await setup();
    const C = await mustConnectClient(e.m, await e.m.loginTicket('alice', PASSWORD));
    // 连接在用：取健康信息之前、之后各一来一回（之后那一次的响应到了，之前管理端发给使用端的帧都已经到了）
    await execRoundTrip(C, e.A, 'x1');
    await pollStored(e);
    await execRoundTrip(C, e.A, 'x2');

    // 前提：使用端确实收到了帧
    expect(C.frames.length).toBeGreaterThan(0);
    expectNothingIn(JSON.stringify(C.frames), '使用端收到的帧');
    // 健康信息的请求只发给中转端、只经自动回复那条路（不进使用端）
    expect(JSON.stringify(C.frames).includes('agent.health')).toBe(false);
  });

  test('使用端自己发 agent.health：被拒绝（UNKNOWN_METHOD），中转端没收到；响应里也没有健康信息', async () => {
    const e = await setup();
    await pollStored(e);
    const C = await mustConnectClient(e.m, await e.m.loginTicket('alice', PASSWORD));
    sendRpc(C, 'h1', 'agent.health', {});
    const res = await within(C.next(isResponse('h1')), APPLY_DEADLINE_MS, 'agent.health response');
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('UNKNOWN_METHOD');
    expectNothingIn(JSON.stringify(C.frames), '使用端收到的帧');
    // 中转端只收到过管理端自己那一次（自动回复），没有使用端转来的
    expect(e.A.answeredHealth).toHaveLength(1);
    expect(e.A.frames.some((f) => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.method === 'agent.health')).toBe(false);
  });
});

describe('vm-health / 健康信息只给管理员看 / 换票据的响应', () => {
  test('子账号换票据：响应里只有 ticket、expiresInMs 和 vm.name，没有 Claude 账号信息和额度', async () => {
    const e = await setup();
    await pollStored(e);
    const refreshToken = await e.m.login('alice', PASSWORD);
    const raw = await clientRaw(e.m, '/client/api/ticket', { bearer: refreshToken });
    expect(raw.status).toBe(200);
    const body = jsonOf(raw);
    expect(Object.keys(body ?? {}).sort()).toEqual(['expiresInMs', 'ticket', 'vm']);
    expect(Object.keys(body.vm)).toEqual(['name']);
    expect(body.vm.name).toBe('vm-a');
    expectNothingIn(raw.body.toString('utf8'), '换票据的响应');
  });

  test('补充（tasks 12.1 第 5 项）：子账号的 HTTPS API（登录、改密码、退出、不存在的路径）都不返回健康信息；不带管理员会话取不到后台的 VM', async () => {
    const e = await setup();
    await pollStored(e);
    const texts: Array<[string, string]> = [];

    const login = await clientRaw(e.m, '/client/api/login', { body: { username: 'alice', password: PASSWORD } });
    expect(login.status).toBe(200);
    texts.push(['登录的响应', login.body.toString('utf8')]);
    const refreshToken = jsonOf(login).refreshToken as string;

    const pw = await clientRaw(e.m, '/client/api/password', { bearer: refreshToken, body: { oldPassword: PASSWORD, newPassword: 'deepsea-test-pass-2-longer' } });
    texts.push(['改密码的响应', pw.body.toString('utf8')]);
    const rt2 = pw.status === 200 ? (jsonOf(pw).refreshToken as string) : refreshToken;

    for (const p of ['/client/api/health', '/client/api/vm', '/client/api/vms', `/client/api/vms/${e.vmId}`, '/client/api/alerts']) {
      for (const method of ['GET', 'POST']) {
        const r = await clientRaw(e.m, p, { method, bearer: rt2 });
        expect(r.status, `${method} ${p}`).not.toBe(200);
        texts.push([`${method} ${p} 的响应`, r.body.toString('utf8')]);
      }
    }
    // 子账号的凭据当作后台会话用：取不到
    for (const p of ['/admin/api/vms', `/admin/api/vms/${e.vmId}`, '/admin/api/alerts']) {
      const r = await e.m.adminRequest('GET', p, { headers: { authorization: `Bearer ${rt2}` } });
      expect(r.status, `GET ${p} 不带管理员会话`).toBe(401);
      texts.push([`GET ${p}（不带管理员会话）的响应`, r.text]);
    }

    const logout = await clientRaw(e.m, '/client/api/logout', { bearer: rt2 });
    texts.push(['退出的响应', logout.body.toString('utf8')]);

    for (const [where, text] of texts) expectNothingIn(text, where);
  });
});
