// 集成测试：Hyper-V 的建 VM 实现里 VLAN 号的并发分配（manager/src/vm/hyperv-provider.ts；p3b-vm-access 审查意见 F7）。
// 依据：openspec/changes/p3b-vm-access/specs/hyperv-provider/spec.md「VLAN 号的分配」（两台同时建拿不到同一个号）；
//       design.md 决策 2。
//
// 场景测试 vlan.int.test.ts 的「同时建两台」只覆盖"第一台还在建、第二台来查"。这里覆盖审查意见 F7 的先后：
// 第二台的 listSwitchVlans 在第一台接上交换机之前就查完了（结果里没有第一台），但它的结果在第一台建完、去掉"正在建"
// 的登记之后才回到 provider。直接对 createHyperVProvider 测，runner 是假 Hyper-V 外面包一层：第二次 listSwitchVlans
// 先在假 Hyper-V 里查完，再停住等测试放行；第一台的 createVm 用 hv.hold 停住。不用延时赛跑。
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { createFakeHyperV, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeHyperV } from '../../packages/test-kit/src/index.ts';
import type { OpRunner } from '../src/hyperv/vms.ts';
import { generateCa } from '../src/tls.ts';
import { createHyperVProvider, DEFAULT_HYPERV_NAMES } from '../src/vm/hyperv-provider.ts';
import type { VmProvider } from '../src/vm/provider.ts';

const SWITCH = DEFAULT_HYPERV_NAMES.switchName;
/** 单步等待（停住的调用被走到）的期限。 */
const STEP_MS = 3_000;
/** 用例期限：建三台假 VM（写 seed ISO）。宿主机忙时集成层默认的 5 秒偏紧。 */
const TEST_TIMEOUT_MS = 15_000;

let caPem = '';
beforeAll(async () => {
  caPem = (await generateCa()).certPem;
});

const TOKEN = `deepsea_at_${'A'.repeat(43)}`;
const spec = (vmId: string): Parameters<VmProvider['create']>[0] => ({ vmId, cpuCount: 2, memoryMiB: 4096, diskGiB: 64, agentToken: TOKEN });

function within<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${STEP_MS} ms 内没有等到：${what}`)), STEP_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

interface Env {
  hv: FakeHyperV;
  provider: VmProvider;
  /** 让下一次 listSwitchVlans 在假 Hyper-V 里查完之后停住；reached 在查完时完成，release 放行结果。 */
  holdListResult(): { reached: Promise<void>; release(): void };
}

function setup(): Env {
  const hv = createFakeHyperV();
  hv.addSwitch(SWITCH, 'Private');
  const dir = makeTempDir('hvvlanrace');
  const vmRoot = path.join(dir, 'vms');
  const image = path.join(dir, 'agent-0123456789abcdef.vhdx');
  writeFileSync(image, 'deepsea-test fake agent image, not a real vhdx\n');
  mkdirSync(vmRoot);
  const listHolds: Array<{ reached: () => void; gate: Promise<void> }> = [];
  const runner: OpRunner = async (op, params) => {
    const result = await hv.runner(op, params);
    if (op === 'listSwitchVlans') {
      const h = listHolds.shift();
      if (h !== undefined) {
        h.reached();
        await h.gate;
      }
    }
    return result;
  };
  const provider = createHyperVProvider({
    runner,
    names: DEFAULT_HYPERV_NAMES,
    vmRoot,
    agentEntryPort: () => 8443,
    caPem,
    infra: { readiness: () => ({ ok: true }), agentImage: () => image },
    imageVirtualSizeBytes: () => 10 * 1024 ** 3,
  });
  return {
    hv,
    provider,
    holdListResult() {
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const reachedP = new Promise<void>((r) => (reached = r));
      listHolds.push({ reached, gate });
      return { reached: reachedP, release };
    },
  };
}

const vlanOf = (r: { providerData: unknown }): number => (r.providerData as { vlan: number }).vlan;

describe('hyperv-provider / VLAN 号的分配（并发，审查意见 F7）', () => {
  test(
    '第二台查 VLAN 时第一台还没接上交换机、查的结果在第一台建完之后才回来：两台的号不同',
    async () => {
      const { hv, provider, holdListResult } = setup();
      // 第一台：查完 VLAN、取了号，停在建 VM 那一步
      const createHold = hv.hold('createVm');
      const a = provider.create(spec('vm-aaaaaaaaaaaa'));
      const heldA = await within(createHold.reached, '第一台的 createVm');
      expect(heldA.params['vlan'], '前提：第一台拿到 VLAN 2').toBe(2);

      // 第二台：listSwitchVlans 现在查（第一台还不在交换机上），结果停住
      const listB = holdListResult();
      const b = provider.create(spec('vm-bbbbbbbbbbbb'));
      await within(listB.reached, '第二台的 listSwitchVlans 查完');
      expect(hv.vm('deepsea-vm-aaaaaaaaaaaa'), '前提：第二台查的时候第一台还没建出来').toBeUndefined();

      // 第一台建完（接上交换机，去掉"正在建"的登记），之后第二台的查询结果才回来
      createHold.release();
      const ra = await within(a, '第一台建完');
      expect(hv.vm('deepsea-vm-aaaaaaaaaaaa')?.adapters.map((x) => x.accessVlan), '前提：第一台已经在交换机上').toEqual([2]);
      listB.release();
      const rb = await within(b, '第二台建完');

      expect(vlanOf(ra)).toBe(2);
      expect(vlanOf(rb), '第二台不能和第一台同一个 VLAN').not.toBe(2);
      const onSwitch = hv.vms.flatMap((v) => v.adapters.filter((x) => x.switchName === SWITCH).map((x) => x.accessVlan));
      expect(new Set(onSwitch).size, `交换机上的 VLAN 不重复：${JSON.stringify(onSwitch)}`).toBe(onSwitch.length);

      // 之后（查询在两台都建完之后才开始）照常取最小空号
      const rc = await within(provider.create(spec('vm-cccccccccccc')), '第三台建完');
      expect(vlanOf(rc)).toBe(4);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '建完的号在之后开始的一次查询里看不到（VM 被删了）时，号可以再用',
    async () => {
      const { hv, provider } = setup();
      const ra = await within(provider.create(spec('vm-aaaaaaaaaaaa')), '第一台建完');
      expect(vlanOf(ra)).toBe(2);
      // 有人在 Hyper-V 上删了它：之后开始的查询里没有 VLAN 2
      hv.dropVm('deepsea-vm-aaaaaaaaaaaa');
      const rb = await within(provider.create(spec('vm-bbbbbbbbbbbb')), '第二台建完');
      expect(vlanOf(rb), '不再被进程内的登记占着').toBe(2);
    },
    TEST_TIMEOUT_MS,
  );
});
