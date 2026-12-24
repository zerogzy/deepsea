// 场景测试：hyperv-provider / 已分配的 VM 被关机后自动开机
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「已分配的 VM 被关机后自动开机」；design.md 决策 4
// （infra/auto-start.ts：每 AUTO_START_CHECK_MS 看一遍 assigned 的 VM，中转端离线超过 AUTO_START_OFFLINE_MS 的调
// provider.state；stopped 的调 startVm，记管理审计 vm.auto_start（操作者是系统：记录里 actor 为 null）；1 小时内已经开过
// AUTO_START_MAX_PER_HOUR 次的不再开，记告警 vm_stopped_repeatedly，重新上线之前只告警一次；running、missing 不处理；
// 没分配的不自动开机）。
//
// 时钟是注入的假时钟：断开中转端、在 Hyper-V 上关机都发生在同一个假时刻，然后按 60 秒一步推进。检查的时刻和断开的时刻
// 怎么对齐不规定（"满 2 分钟"和"超过 2 分钟"），所以断言"已开机"前推进 AUTO_START_OFFLINE_MS + 2 × AUTO_START_CHECK_MS，
// 断言"还没开"只在离线不到 AUTO_START_OFFLINE_MS 时做。
//
// "没有开机""没有告警"这类反面断言都配一台同时被关机的已分配 VM 作对照：它被开机了，说明这段时间里检查确实跑过。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../../../packages/test-kit/src/index.ts';
import { AUTO_START_CHECK_MS, AUTO_START_MAX_PER_HOUR, AUTO_START_OFFLINE_MS, AUTO_START_WINDOW_MS } from '../../../src/infra/auto-start.ts';
import { auditRecords, waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import { sleep } from '../helpers.ts';
import { startHvEnv } from './helpers.ts';
import type { HvEnv } from './helpers.ts';
import {
  advance,
  agentDown,
  agentUp,
  alertList,
  assignedVm,
  NO_CALL_GRACE_MS,
  POWER_TEST_TIMEOUT_MS,
  readyVm,
  startCount,
  until,
  waitAlerts,
} from './power-helpers.ts';

/** 断言"已开机"之前推进的时长：离线门槛加两次检查的间隔，不管检查时刻怎么对齐都至少有一次检查看到离线超过门槛。 */
const PAST_OFFLINE_MS = AUTO_START_OFFLINE_MS + 2 * AUTO_START_CHECK_MS;

let env: HvEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

async function start(): Promise<{ env: HvEnv; clock: FakeClock }> {
  const clock = createFakeClock();
  env = await startHvEnv({ clock });
  return { env, clock };
}

const autoStarts = (recs: Rec[], vmId: string): Rec[] =>
  recs.filter((r) => r.cat === 'admin' && r.action === 'vm.auto_start' && r.target?.id === vmId);

describe('hyperv-provider / 已分配的 VM 被关机后自动开机', () => {
  test(
    'hyperv-provider / 已分配的 VM 被关机后自动开机 / 关机后自动开机',
    async () => {
      const { env, clock } = await start();
      const { m, hv } = env;
      const a = await assignedVm(env, 'vm-a', 'alice');
      const before = startCount(hv, a.hvName);

      // 子账号在 VM 里关机：Hyper-V 上 Off，中转端断开
      const conn = await agentUp(m, a.token, a.vmId);
      hv.setVmState(a.hvName, 'Off');
      await agentDown(m, conn, a.vmId);

      // 离线不到 2 分钟：还不开
      await advance(clock, AUTO_START_OFFLINE_MS - AUTO_START_CHECK_MS / 2);
      await sleep(NO_CALL_GRACE_MS);
      expect(startCount(hv, a.hvName) - before, '离线不到 2 分钟时不开机').toBe(0);

      // 离线满 2 分钟之后：开机一次
      await advance(clock, PAST_OFFLINE_MS - (AUTO_START_OFFLINE_MS - AUTO_START_CHECK_MS / 2));
      await until(`${a.hvName} 被开机`, () => startCount(hv, a.hvName) - before >= 1);
      expect(hv.vm(a.hvName)?.state, '开机后 Hyper-V 上是 Running').toBe('Running');

      // 审计：一条 vm.auto_start，操作者是系统（actor 为 null），对象是这台 VM
      const recs = await waitAudit(m, (r) => autoStarts(r, a.vmId).length >= 1, `${a.vmId} 的 vm.auto_start`);
      const hits = autoStarts(recs, a.vmId);
      expect(hits).toHaveLength(1);
      expect(hits[0]!.kind).toBe('admin');
      expect(hits[0]!.actor, '操作者是系统（actor 为 null）').toBeNull();
      expect(hits[0]!.target).toMatchObject({ type: 'vm', id: a.vmId });

      // 再过几次检查（VM 在跑，中转端仍离线）：没有再开
      await advance(clock, 3 * AUTO_START_CHECK_MS);
      await sleep(NO_CALL_GRACE_MS);
      expect(startCount(hv, a.hvName) - before, '只开了一次').toBe(1);
      expect(autoStarts(await auditRecords(m), a.vmId), '只有一条 vm.auto_start').toHaveLength(1);
    },
    POWER_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 已分配的 VM 被关机后自动开机 / 一小时内第 4 次',
    async () => {
      const { env, clock } = await start();
      const { m, s, hv } = env;
      const a = await assignedVm(env, 'vm-a', 'alice');
      // 对照：另一台已分配的 VM，等 a 告警之后再关机，证明告警之后检查还在跑
      const b = await assignedVm(env, 'vm-b', 'bob');
      const beforeA = startCount(hv, a.hvName);
      const beforeB = startCount(hv, b.hvName);
      const repeated = (alerts: any[]): any[] => alerts.filter((x) => x.kind === 'vm_stopped_repeatedly');

      // 前提：4 轮加上之后的观察都在 1 小时之内（窗口从第一次开机算起）
      const rounds = AUTO_START_MAX_PER_HOUR + 1;
      expect(rounds * PAST_OFFLINE_MS + PAST_OFFLINE_MS * 2).toBeLessThan(AUTO_START_WINDOW_MS);

      for (let i = 1; i <= rounds; i++) {
        // 每轮：中转端连上（开机后上线），VM 被关机、中转端断开，离线满 2 分钟
        const conn = await agentUp(m, a.token, a.vmId);
        hv.setVmState(a.hvName, 'Off');
        await agentDown(m, conn, a.vmId);
        await advance(clock, PAST_OFFLINE_MS);
        if (i <= AUTO_START_MAX_PER_HOUR) {
          await until(`第 ${i} 次关机后 ${a.hvName} 被开机`, () => startCount(hv, a.hvName) - beforeA >= i);
          expect(startCount(hv, a.hvName) - beforeA, `第 ${i} 轮之后的开机次数`).toBe(i);
          expect(repeated(await alertList(s)), `第 ${i} 轮之后还没有 vm_stopped_repeatedly`).toEqual([]);
        }
      }

      // 第 4 次：没有开机，有一条 vm_stopped_repeatedly，对象是这台 VM
      const alerts = await waitAlerts(s, (l) => repeated(l).length >= 1, 'vm_stopped_repeatedly');
      expect(repeated(alerts)).toHaveLength(1);
      expect(repeated(alerts)[0]!.vmId).toBe(a.vmId);
      expect(startCount(hv, a.hvName) - beforeA, '第 4 次没有开机').toBe(AUTO_START_MAX_PER_HOUR);
      expect(hv.vm(a.hvName)?.state).toBe('Off');
      const recs = await auditRecords(m);
      expect(autoStarts(recs, a.vmId), '审计里正好 3 条 vm.auto_start').toHaveLength(AUTO_START_MAX_PER_HOUR);
      for (const r of autoStarts(recs, a.vmId)) expect(r.actor).toBeNull();

      // 之后它继续关着（中转端没重新上线）：对照 b 被关机并被开机（检查还在跑），a 没有再开、没有第二条告警
      expect(startCount(hv, b.hvName) - beforeB, '前提：b 还没被开过').toBe(0);
      hv.setVmState(b.hvName, 'Off');
      await advance(clock, PAST_OFFLINE_MS * 2);
      await until(`对照 ${b.hvName} 被开机`, () => startCount(hv, b.hvName) - beforeB >= 1);
      await sleep(NO_CALL_GRACE_MS);
      expect(startCount(hv, a.hvName) - beforeA, '之后也没有开机').toBe(AUTO_START_MAX_PER_HOUR);
      expect(hv.vm(a.hvName)?.state).toBe('Off');
      const later = repeated(await alertList(s));
      expect(later, '没有第二条 vm_stopped_repeatedly').toHaveLength(1);
      expect(later[0]!.vmId).toBe(a.vmId);
    },
    POWER_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 已分配的 VM 被关机后自动开机 / 没分配的 VM',
    async () => {
      const { env, clock } = await start();
      const { m, hv } = env;
      // u：ready、没有分配；c：已分配的对照
      const u = await readyVm(env, 'vm-u');
      const c = await assignedVm(env, 'vm-c', 'carol');
      const beforeU = startCount(hv, u.hvName);
      const beforeC = startCount(hv, c.hvName);
      expect(m.store.vms.get(u.vmId)?.assignedTo ?? null, '前提：u 没有分配').toBeNull();

      // 两台同时被关机，中转端都离线（readyVm 返回时已断开）；推进 10 分钟
      hv.setVmState(u.hvName, 'Off');
      hv.setVmState(c.hvName, 'Off');
      await advance(clock, 10 * 60_000);

      // 对照 c 被开机：这段时间里检查确实跑过
      await until(`对照 ${c.hvName} 被开机`, () => startCount(hv, c.hvName) - beforeC >= 1);
      await sleep(NO_CALL_GRACE_MS);
      expect(startCount(hv, u.hvName) - beforeU, '没分配的 VM 没有被开机').toBe(0);
      expect(hv.vm(u.hvName)?.state).toBe('Off');
      expect(autoStarts(await auditRecords(m), u.vmId), '没有它的 vm.auto_start').toEqual([]);
      expect(m.store.vms.get(u.vmId)?.state, 'u 仍是 ready').toBe('ready');
    },
    POWER_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 已分配的 VM 被关机后自动开机 / 中转端离线但 VM 在跑',
    async () => {
      const { env, clock } = await start();
      const { m, s, hv } = env;
      // a：已分配、中转端离线、VM 在跑；b：已分配、被关机的对照
      const a = await assignedVm(env, 'vm-a', 'alice');
      const b = await assignedVm(env, 'vm-b', 'bob');
      const beforeA = startCount(hv, a.hvName);
      const beforeB = startCount(hv, b.hvName);
      expect(hv.vm(a.hvName)?.state, '前提：a 在跑').toBe('Running');

      hv.setVmState(b.hvName, 'Off');
      await advance(clock, PAST_OFFLINE_MS);

      await until(`对照 ${b.hvName} 被开机`, () => startCount(hv, b.hvName) - beforeB >= 1);
      await sleep(NO_CALL_GRACE_MS);
      expect(startCount(hv, a.hvName) - beforeA, 'VM 在跑时没有调用开机').toBe(0);
      expect(autoStarts(await auditRecords(m), a.vmId), '没有它的 vm.auto_start').toEqual([]);
      const aboutA = (await alertList(s)).filter((x) => x.vmId === a.vmId);
      expect(aboutA, '没有因此告警').toEqual([]);
    },
    POWER_TEST_TIMEOUT_MS,
  );
});
