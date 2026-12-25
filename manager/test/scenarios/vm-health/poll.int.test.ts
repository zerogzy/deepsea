// 场景测试：vm-health（管理端这一侧）/ 健康信息、登录失效时提示
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md
//   「健康信息」的"每 60 秒取一次"（取健康信息本身、命令失败在 agent/test/scenarios/vm-health/）；
//   「登录失效时提示」的"登录失效""重新授权后"。
// design.md 决策 13（中转端连上后用时钟每 60 秒取一次，第一次在连上 60 秒后；结果存进 vms.health；loginInvalid：ready 或
// assigned 的 VM，auth.loggedIn 为 false 时标上、告警一次，重新授权成功或之后又是 true 时去掉）、决策 12（授权成功后去掉
// loginInvalid、立即取一次健康信息）、决策 18（假时钟）。
//
// 中转端用原始连接（answerHealth: false），测试自己回每一次 agent.health；登录状态从真实录制 auth-status、
// auth-status-logged-out 派生（helpers.ts 的 authFromRecording）。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { RECORDED_LINK } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { answerSubmit, signInSubmit, startWithRaw } from '../claude-sign-in/helpers.ts';
import { createVmAs, subWithVmAs } from '../helpers.ts';
import { answerHealth, getVm, healthWith, isHealthRequest, loggedIn, loggedOut, pollOnce, POLL_MS, rawAgentNoHealth, unresolvedAlerts, waitVm } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

const PASSWORD = 'deepsea-test-pass-1';
const SPEC_CODE = 'AbCdEfGhIj#KlMnOpQrSt';

async function setup(): Promise<{ m: TestManager; s: AdminClient; clock: FakeClock }> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock });
  tm = m;
  return { m, s: await m.adminSession(), clock };
}

/** 让出几轮事件循环、再等一小段真实时间，给"本不该发出的请求"一个到达的机会。 */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
}

describe('vm-health / 健康信息 / 每 60 秒取一次', () => {
  test('一台 VM 在线 3 分钟（假时钟）：管理端调了 3 次 agent.health，第一次在连上 60 秒后；GET vms/<ID> 的 health 是最后一次的结果', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    const A = await rawAgentNoHealth(m, vmId, agentToken);

    // 每次回的不一样（磁盘剩余、版本不同），用来认出"最后一次"
    const results = [1, 2, 3].map((i) =>
      healthWith({ auth: loggedIn().auth, claudeVersion: `2.1.33${i} (Claude Code)`, disk: { totalBytes: 64e9, freeBytes: i * 1e9 } }),
    );

    // 连上不到 60 秒：还没取
    await clock.advanceAsync(POLL_MS - 1);
    await settle();
    expect(A.frames.filter(isHealthRequest)).toHaveLength(0);
    await clock.advanceAsync(1);
    await answerHealth(A, results[0]!);
    await waitVm(s, vmId, (vm) => vm.healthAt === new Date(clock.now()).toISOString(), 'first health stored');

    for (const h of results.slice(1)) await pollOnce(clock, A, s, vmId, h);

    await settle();
    expect(A.frames.filter(isHealthRequest)).toHaveLength(3);
    const vm = await getVm(s, vmId);
    expect(vm.health).toEqual(results[2]);
    expect(vm.healthAt).toBe(new Date(clock.now()).toISOString());
    // 前提：一直在线
    expect(vm.online).toBe(true);
  });

  test('补充（决策 13）：某一次没回（30 秒期限到了）不改已存的健康信息，下一个 60 秒照常再取', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    const A = await rawAgentNoHealth(m, vmId, agentToken);
    const first = await pollOnce(clock, A, s, vmId, loggedIn());

    // 第二次不回：时钟走过 30 秒的期限
    await clock.advanceAsync(POLL_MS);
    await A.next(isHealthRequest);
    await clock.advanceAsync(30_000);
    await settle();
    const vm = await getVm(s, vmId);
    expect(vm.health).toEqual(first.health);
    expect(vm.healthAt).toBe(first.healthAt);

    // 第三次照常
    await clock.advanceAsync(POLL_MS - 30_000);
    const h3 = healthWith({ auth: loggedIn().auth, claudeVersion: '2.1.999 (Claude Code)' });
    await answerHealth(A, h3);
    const third = await waitVm(s, vmId, (v) => v.healthAt === new Date(clock.now()).toISOString(), 'third health stored');
    expect(third.health).toEqual(h3);
    expect(A.frames.filter(isHealthRequest)).toHaveLength(3);
  });
});

describe('vm-health / 登录失效时提示 / 登录失效', () => {
  test('assigned 的 VM 的健康信息变成 loggedIn false（录制 auth-status-logged-out）：loginInvalid 为 true，告警页多一条登录失效；状态仍为 assigned', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken, subId } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const A = await rawAgentNoHealth(m, vmId, agentToken);

    let vm = await pollOnce(clock, A, s, vmId, loggedIn());
    expect(vm.loginInvalid).toBe(false);
    expect(await unresolvedAlerts(s)).toEqual([]);

    vm = await pollOnce(clock, A, s, vmId, loggedOut());
    expect(vm.loginInvalid).toBe(true);
    expect(vm.state).toBe('assigned');
    const alerts = await unresolvedAlerts(s);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'login_invalid', vmId, vmName: 'vm-a', subAccountId: subId, resolvedAt: null });
    expect(typeof alerts[0].message).toBe('string');
    expect(alerts[0].message.length).toBeGreaterThan(0);

    // 又一次 loggedIn false：标记还在，不再多告警（决策 13：由不标到标时告警一次）
    vm = await pollOnce(clock, A, s, vmId, loggedOut());
    expect(vm.loginInvalid).toBe(true);
    expect(await unresolvedAlerts(s)).toHaveLength(1);

    // 之后又是 true：去掉
    vm = await pollOnce(clock, A, s, vmId, loggedIn());
    expect(vm.loginInvalid).toBe(false);
    expect(vm.state).toBe('assigned');
  });

  test('补充（决策 13）：auth 为 null（claude 命令失败）时不动标记；awaiting_auth 的 VM 没登录不算失效', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const A = await rawAgentNoHealth(m, vmId, agentToken);
    await pollOnce(clock, A, s, vmId, loggedOut());
    const vm = await pollOnce(clock, A, s, vmId, healthWith({ auth: null }));
    expect(vm.loginInvalid).toBe(true);

    // awaiting_auth 的 VM
    const b = await createVmAs(m, s, 'vm-b');
    const B = await rawAgentNoHealth(m, b.vmId, b.agentToken);
    expect((await getVm(s, b.vmId)).state).toBe('awaiting_auth');
    // 再过 60 秒：vm-a、vm-b 都到点（vm-a 这次不回，只看 vm-b）
    await clock.advanceAsync(POLL_MS);
    await answerHealth(B, loggedOut());
    const vb = await waitVm(s, b.vmId, (v) => v.health !== null, 'vm-b health stored');
    expect(vb.loginInvalid).toBe(false);
    expect((await unresolvedAlerts(s)).filter((a) => a.vmId === b.vmId)).toEqual([]);
  });
});

describe('vm-health / 登录失效时提示 / 重新授权后', () => {
  test('标了 loginInvalid 的 VM 重新授权成功：loginInvalid 为 false（授权成功时就去掉，不等下一次健康信息）', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const A = await rawAgentNoHealth(m, vmId, agentToken);
    const vm = await pollOnce(clock, A, s, vmId, loggedOut());
    expect(vm.loginInvalid).toBe(true);

    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, SPEC_CODE);
    await answerSubmit(A, { ok: true });
    expect((await resP).status).toBe(200);
    // 授权成功后管理端立即取一次健康信息（决策 12）；先不回它，确认标记是授权成功本身去掉的
    const req = await A.next(isHealthRequest);
    const after = await getVm(s, vmId);
    expect(after.loginInvalid).toBe(false);
    expect(after.state).toBe('assigned');

    A.send({ ch: 'rpc', id: req.id, result: loggedIn() });
    const at = new Date(clock.now()).toISOString();
    const stored = await waitVm(s, vmId, (v) => v.healthAt === at && v.health?.auth?.loggedIn === true, 'health after sign-in stored');
    expect(stored.loginInvalid).toBe(false);
  });
});
