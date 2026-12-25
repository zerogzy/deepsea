// 场景测试：hyperv-provider / 和 Hyper-V 对不上时只告警
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「和 Hyper-V 对不上时只告警」；design.md 决策 4
// （infra/reconcile.ts：基础设施就绪后跑一次，之后每 RECONCILE_MS 一次；库里未销毁、有 providerData 的 VM 在 Hyper-V 上
// 是 missing 的告警 vm_missing，每台一次；Hyper-V 上 deepsea-vm- 开头、库里没有对应未销毁记录的告警 vm_orphan，带名字，
// 每个名字一次；都不自动处理）。
//
// 时钟是注入的假时钟。注入的基础设施一开始就是就绪的，第一次核对在启动时还是在第一个 RECONCILE_READY_POLL_MS 到点时不规定：
// 准备好之后推进 RECONCILE_MS + RECONCILE_READY_POLL_MS + 一步，保证准备好之后至少核对过一次。
// "再核对一次没有第二条"配一个对照：两次核对之间在 Hyper-V 上再放一台孤儿 VM，它的 vm_orphan 出现，说明第二次核对确实跑过。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../../../packages/test-kit/src/index.ts';
import { RECONCILE_MS, RECONCILE_READY_POLL_MS } from '../../../src/infra/reconcile.ts';
import { getVm, startHvEnv } from './helpers.ts';
import type { HvEnv } from './helpers.ts';
import { advance, alertList, destructiveCalls, POWER_TEST_TIMEOUT_MS, readyVm, waitAlerts } from './power-helpers.ts';

/** 准备好之后到断言之前推进的时长：不管第一次核对在什么时候，准备好之后至少核对过一次。 */
const FIRST_RECONCILE_MS = RECONCILE_MS + RECONCILE_READY_POLL_MS + 60_000;
/** 两次断言之间推进的时长：中间至少核对过一次。 */
const NEXT_RECONCILE_MS = RECONCILE_MS + 60_000;

const ORPHAN = 'deepsea-vm-ffffffffffff';
const ORPHAN_2 = 'deepsea-vm-eeeeeeeeeeee';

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

const ofKind = (alerts: any[], kind: string): any[] => alerts.filter((a) => a.kind === kind);
/** 告警的 detail 里带着这个名字（字段名不规定，按值查）。 */
const orphansNamed = (alerts: any[], name: string): any[] =>
  ofKind(alerts, 'vm_orphan').filter((a) => JSON.stringify(a.detail ?? null).includes(name));

/** 数据库里这台 VM 和核对相关的字段。 */
function rowOf(env: HvEnv, vmId: string): Record<string, unknown> {
  const r = env.m.store.vms.get(vmId);
  expect(r, `数据库里有 ${vmId}`).toBeDefined();
  return { state: r!.state, destroying: r!.destroying, createFailed: r!.createFailed, providerData: r!.providerData, assignedTo: r!.assignedTo };
}

describe('hyperv-provider / 和 Hyper-V 对不上时只告警', () => {
  test(
    'hyperv-provider / 和 Hyper-V 对不上时只告警 / 库里有、Hyper-V 上没有',
    async () => {
      const { env, clock } = await start();
      const { s, hv } = env;
      const a = await readyVm(env, 'vm-a');
      const rowBefore = rowOf(env, a.vmId);
      expect(rowBefore.state).toBe('ready');

      // 有人在 Hyper-V 管理器里删了它
      hv.dropVm(a.hvName);
      await advance(clock, FIRST_RECONCILE_MS);

      const alerts = await waitAlerts(s, (l) => ofKind(l, 'vm_missing').some((x) => x.vmId === a.vmId), `${a.vmId} 的 vm_missing`);
      expect(ofKind(alerts, 'vm_missing'), '正好一条 vm_missing，对象是这台').toEqual([expect.objectContaining({ kind: 'vm_missing', vmId: a.vmId })]);
      // 记录和状态不变，没有被删
      expect(rowOf(env, a.vmId)).toEqual(rowBefore);
      expect((await getVm(s, a.vmId)).state).toBe('ready');

      // 再核对一次（对照：中间放一台孤儿 VM，它的告警出现说明核对又跑了）：没有第二条 vm_missing
      hv.addVm({ name: ORPHAN });
      await advance(clock, NEXT_RECONCILE_MS);
      const again = await waitAlerts(s, (l) => orphansNamed(l, ORPHAN).length >= 1, `对照 ${ORPHAN} 的 vm_orphan`);
      expect(ofKind(again, 'vm_missing'), '再核对一次没有第二条').toHaveLength(1);
      expect(rowOf(env, a.vmId)).toEqual(rowBefore);
      expect(hv.vm(a.hvName), 'Hyper-V 上没有被重建').toBeUndefined();
    },
    POWER_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 和 Hyper-V 对不上时只告警 / Hyper-V 上有、库里没有',
    async () => {
      const { env, clock } = await start();
      const { m, s, hv } = env;
      expect(m.store.vms.get('vm-ffffffffffff'), '前提：库里没有 vm-ffffffffffff').toBeUndefined();
      hv.addVm({ name: ORPHAN });
      await advance(clock, FIRST_RECONCILE_MS);

      const alerts = await waitAlerts(s, (l) => orphansNamed(l, ORPHAN).length >= 1, `${ORPHAN} 的 vm_orphan`);
      expect(orphansNamed(alerts, ORPHAN), `正好一条带 ${ORPHAN} 的 vm_orphan`).toHaveLength(1);
      // 这台 VM 在 Hyper-V 上还在，没有对它做任何改动
      expect(hv.vm(ORPHAN), `${ORPHAN} 还在`).toBeDefined();
      expect(hv.vm(ORPHAN)?.state).toBe('Running');
      expect(destructiveCalls(hv, ORPHAN)).toEqual([]);

      // 每个名字只告警一次：再核对一次（对照：中间放第二台孤儿 VM，它的告警出现），ORPHAN 仍只有一条
      hv.addVm({ name: ORPHAN_2 });
      await advance(clock, NEXT_RECONCILE_MS);
      const again = await waitAlerts(s, (l) => orphansNamed(l, ORPHAN_2).length >= 1, `对照 ${ORPHAN_2} 的 vm_orphan`);
      expect(orphansNamed(again, ORPHAN), `${ORPHAN} 只告警一次`).toHaveLength(1);
      expect(orphansNamed(again, ORPHAN_2)).toHaveLength(1);
      expect(hv.vm(ORPHAN)).toBeDefined();
      expect(hv.vm(ORPHAN_2)).toBeDefined();
      expect(destructiveCalls(hv, ORPHAN)).toEqual([]);
      expect(destructiveCalls(hv, ORPHAN_2)).toEqual([]);
    },
    POWER_TEST_TIMEOUT_MS,
  );

  test(
    'hyperv-provider / 和 Hyper-V 对不上时只告警 / 别的 VM 不管',
    async () => {
      const { env, clock } = await start();
      const { s, hv } = env;
      const others = ['deepsea-router', 'moor-dev', 'win11'];
      for (const name of others) hv.addVm({ name });
      // 对照：同时放一台孤儿 VM，它的告警出现说明核对确实跑过
      hv.addVm({ name: ORPHAN });
      await advance(clock, FIRST_RECONCILE_MS);

      const alerts = await waitAlerts(s, (l) => orphansNamed(l, ORPHAN).length >= 1, `对照 ${ORPHAN} 的 vm_orphan`);
      expect(ofKind(alerts, 'vm_orphan'), '只有对照的那一条 vm_orphan').toHaveLength(1);
      expect(ofKind(alerts, 'vm_missing')).toEqual([]);
      for (const name of others) {
        const about = alerts.filter((a) => JSON.stringify(a).includes(name));
        expect(about, `没有因 ${name} 告警`).toEqual([]);
        expect(hv.vm(name), `${name} 还在`).toBeDefined();
        expect(destructiveCalls(hv, name)).toEqual([]);
      }
      // 告警列表的全部内容（所有种类）都不提到这几台
      expect(JSON.stringify(await alertList(s))).not.toMatch(/deepsea-router|moor-dev|win11/);
    },
    POWER_TEST_TIMEOUT_MS,
  );
});
