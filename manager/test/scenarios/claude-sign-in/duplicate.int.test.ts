// 场景测试：claude-sign-in（管理端这一侧）/ 重复账号的警告
// 依据：openspec/changes/p2-manager/specs/claude-sign-in/spec.md「重复账号的警告」的"同一个账号授权到第二台"。
// design.md 决策 12（授权成功后 awaiting_auth 转为 ready，立即取一次健康信息，查重复账号）、决策 13（duplicateAccount：账号的键是
// orgId + '\n' + email 转小写；每次更新健康信息时在未销毁、有账号信息的 VM 里重算；新出现的重复在告警页记一条）。
//
// 主场景用两台 VM 各接一个真实的测试中转端：授权用 successScript（基于 auth-login-rejected，见 derived-recordings.ts），
// 健康信息用真实录制 version、auth-status 回放，两台 VM 回放的是同一份 auth-status，所以账号相同（账号 X）。
// 补充场景（email 只差大小写）用原始连接自己回健康信息，靠假时钟触发取健康信息。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, createFakeClock, loadCliRecording, MANAGER_CLI_FIXTURES_DIR, parseRecording } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, ReplayScript, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { successScript } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { createVmAs, mustConnectAgent } from '../helpers.ts';
import { authFromRecording, getVm, healthWith, POLL_MS, unresolvedAlerts, waitVm } from '../vm-health/helpers.ts';
import { harness, isMethod, signInStart, signInSubmit } from './helpers.ts';

const h = harness();
afterEach(() => h.teardown());

const SPEC_CODE = 'AbCdEfGhIj#KlMnOpQrSt';

/** `claude --version` 的真实录制（在 fixtures/claude-cli/ 下，不在 manager 子目录里，loadCliRecording 读不到）。 */
function versionScript(): ReplayScript {
  return parseRecording(readFileSync(path.join(MANAGER_CLI_FIXTURES_DIR, '..', 'version.jsonl'), 'utf8'), 'version');
}

/** 建一台 VM，接真实中转端（授权成功、健康信息回放录制 auth-status 的账号），开始授权并提交 code，断言 200。 */
async function signedInVm(m: TestManager, s: AdminClient, name: string): Promise<string> {
  const { vmId, agentToken } = await createVmAs(m, s, name);
  await h.realAgent(m, vmId, agentToken, createCliReplay([successScript(), versionScript(), loadCliRecording('auth-status')]));
  const start = await signInStart(s, vmId);
  expect(start.status, `start ${name}: error=${String(start.body?.error)}`).toBe(200);
  const res = await signInSubmit(s, vmId, SPEC_CODE);
  expect(res.status, `submit ${name}: error=${String(res.body?.error)}`).toBe(200);
  return vmId;
}

const dupAlerts = async (s: AdminClient): Promise<any[]> => (await unresolvedAlerts(s)).filter((a) => a.kind === 'duplicate_account');

describe('claude-sign-in / 重复账号的警告 / 同一个账号授权到第二台', () => {
  test('vm-a 已用账号 X 授权，再给 vm-b 授权、健康信息也是账号 X：两台的 duplicateAccount 都为 true，告警页多一条重复账号；vm-b 照常转为 ready', async () => {
    const { m, s } = await h.setup();
    const X = authFromRecording('auth-status');
    // 前提：录制里有账号的两项
    expect(X.email).toBe('moor-test@example.invalid');
    expect(X.orgId).not.toBeNull();

    const a = await signedInVm(m, s, 'vm-a');
    // 授权成功后立即取了一次健康信息（决策 12）：存下账号 X；只有一台，不算重复
    const va = await waitVm(s, a, (vm) => vm.health !== null, 'vm-a health after sign-in');
    expect(va.health.auth.email).toBe(X.email);
    expect(va.duplicateAccount).toBe(false);
    expect(await dupAlerts(s)).toEqual([]);

    const b = await signedInVm(m, s, 'vm-b');
    const vb = await waitVm(s, b, (vm) => vm.health !== null, 'vm-b health after sign-in');
    expect(vb.health.auth.email).toBe(X.email);
    expect(vb.duplicateAccount).toBe(true);
    expect(vb.state).toBe('ready');
    expect((await getVm(s, a)).duplicateAccount).toBe(true);

    const alerts = await dupAlerts(s);
    expect(alerts).toHaveLength(1);
    expect([...alerts[0].detail.vmIds].sort()).toEqual([a, b].sort());
    expect(typeof alerts[0].message).toBe('string');
    expect(alerts[0].message.length).toBeGreaterThan(0);
    expect(alerts[0].resolvedAt).toBeNull();
    // 不阻止使用：vm-a 也还是 ready
    expect((await getVm(s, a)).state).toBe('ready');
  });

  test('补充（决策 13）：email 只差大小写也算同一个账号；之后再取到同样的健康信息不再多告警', async () => {
    const clock = createFakeClock();
    const { m, s } = await h.setup({ clock });
    const X = authFromRecording('auth-status');
    const conns: TestConnection[] = [];
    const ids: string[] = [];
    for (const [name, email] of [
      ['vm-a', X.email!],
      ['vm-b', X.email!.toUpperCase()],
    ] as const) {
      const { vmId, agentToken } = await createVmAs(m, s, name);
      m.markReady(vmId);
      const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
      conns.push(await mustConnectAgent(m, agentToken, { answerHealth: healthWith({ auth: { ...X, email } }) }));
      await online;
      ids.push(vmId);
    }
    await clock.advanceAsync(POLL_MS);
    const at = new Date(clock.now()).toISOString();
    for (const id of ids) await waitVm(s, id, (vm) => vm.healthAt === at, `${id} health stored`);
    for (const id of ids) expect((await getVm(s, id)).duplicateAccount, id).toBe(true);
    expect(await dupAlerts(s)).toHaveLength(1);

    await clock.advanceAsync(POLL_MS);
    const at2 = new Date(clock.now()).toISOString();
    for (const id of ids) await waitVm(s, id, (vm) => vm.healthAt === at2, `${id} health stored again`);
    expect(await dupAlerts(s)).toHaveLength(1);
    expect(conns.every((c) => c.answeredHealth.length === 2)).toBe(true);
  });

  // 第 1 轮审查 B11（design.md 决策 13）：销毁其中一台后立即重算，剩下的那台不再标着，不用等下一次取健康信息
  test('补充：两台重复、删掉 vm-b 之后，vm-a 的 duplicateAccount 立即变为 false', async () => {
    const clock = createFakeClock();
    const { m, s } = await h.setup({ clock });
    const X = authFromRecording('auth-status');
    const conns: TestConnection[] = [];
    const ids: string[] = [];
    for (const name of ['vm-a', 'vm-b']) {
      const { vmId, agentToken } = await createVmAs(m, s, name);
      m.markReady(vmId);
      const online = m.waitForLog('agent_online', (e) => e.agentId === vmId);
      conns.push(await mustConnectAgent(m, agentToken, { answerHealth: healthWith({ auth: X }) }));
      await online;
      ids.push(vmId);
    }
    await clock.advanceAsync(POLL_MS);
    const at = new Date(clock.now()).toISOString();
    for (const id of ids) await waitVm(s, id, (vm) => vm.healthAt === at, `${id} health stored`);
    for (const id of ids) expect((await getVm(s, id)).duplicateAccount, id).toBe(true);

    const destroyP = s.post(`/admin/api/vms/${ids[1]}/destroy`, { confirmName: 'vm-b' });
    const logout = await conns[1]!.next(isMethod('agent.logout'));
    conns[1]!.send({ ch: 'rpc', id: logout.id, result: {} });
    expect((await destroyP).status).toBe(200);
    expect((await getVm(s, ids[1]!)).state).toBe('destroyed');
    expect((await getVm(s, ids[0]!)).duplicateAccount).toBe(false);
  });
});
