// 场景测试：host-infra / 宿主机的公网地址进丢弃名单（宿主机有公网地址、只有私有地址、公网地址变了、地址来回变、刚重建过）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「宿主机的公网地址进丢弃名单」；design.md 决策 5
//       （hostPublicAddresses：IPv4、非内部、不在路由 VM 丢弃集合里的地址；装网络时作为 dropAddresses 交给 installNetwork，
//       写进路由 VM seed 的 nft 集合 host_public；每 ADDRESS_CHECK_MS 比对一次，和 infra.router.dropAddresses 不一样、
//       而且连续两次查到的结果相同时重建路由 VM，记管理审计 infra.router_rebuilt（操作者是系统：记录里 actor 为 null，
//       detail 里有新旧地址）；两次重建之间至少隔 ROUTER_REBUILD_MIN_INTERVAL_MS）。
//
// 集成层：startInfraEnv 走真实的启动准备；网卡列表是可变的闭包，时钟是 test-kit 的假时钟。
// "一次检查"：假时钟前进 ADDRESS_CHECK_MS，再等管理端读了一次网卡列表、GET infra 的 hostAddresses 是这次的结果。
// "交给网络安装的丢弃地址"按路由 VM seed 里 host_public 集合的元素断言（P3a 的 installNetwork 把 dropAddresses 写在那里）。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../../../packages/test-kit/src/index.ts';
import { ADDRESS_CHECK_MS, ROUTER_REBUILD_MIN_INTERVAL_MS } from '../../../src/infra/prepare.ts';
import { auditRecords, waitAudit } from '../audit-log/helpers.ts';
import type { Rec } from '../audit-log/helpers.ts';
import {
  INFRA_TEST_TIMEOUT_MS,
  INFRA_WAIT_MS,
  infraState,
  interfacesWithPublic,
  ipv4,
  NO_RETRY_OBSERVE_MS,
  privateInterfaces,
  readRouterSeed,
  sleep,
  startInfraEnv,
  waitInfra,
  waitNetworkReady,
} from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

/** 这组用例要跑十来次检查（每次都等一次 GET infra），还有一两次重建：比别的组长一些。 */
const ADDRESS_TEST_TIMEOUT_MS = 40_000;
const POLL_MS = 20;

const OLD = '203.0.114.7';
const NEW = '203.0.114.8';
const NEWER = '203.0.114.9';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

interface AddressEnv {
  env: InfraEnv;
  clock: FakeClock;
  /** 改宿主机的公网地址（null 表示只有私有地址）。 */
  setAddress(a: string | null): void;
  /** 跑一次检查：时钟前进 ADDRESS_CHECK_MS，等管理端读一次网卡、hostAddresses 是 expected。 */
  check(expected: string[]): Promise<void>;
  /** 路由 VM 建了几次（createRouterVm 的调用数）。 */
  builds(): number;
}

async function startAddressEnv(initial: string | null): Promise<AddressEnv> {
  const clock = createFakeClock();
  let current = initial;
  let reads = 0;
  env = await startInfraEnv({
    mode: 'succeed',
    existingSwitch: false,
    clock,
    networkInterfaces: () => {
      reads += 1;
      return current === null ? privateInterfaces() : interfacesWithPublic(current);
    },
  });
  const e = env;
  return {
    env: e,
    clock,
    setAddress(a) {
      current = a;
    },
    async check(expected) {
      const before = reads;
      await clock.advanceAsync(ADDRESS_CHECK_MS);
      const deadline = Date.now() + INFRA_WAIT_MS;
      while (reads === before) {
        if (Date.now() > deadline) throw new Error(`时钟前进 ${ADDRESS_CHECK_MS} ms 后 ${INFRA_WAIT_MS} ms 内管理端没有读网卡列表（没有做检查）`);
        await sleep(POLL_MS);
      }
      await waitInfra(e.s, (st) => JSON.stringify(st.hostAddresses) === JSON.stringify(expected), `hostAddresses = ${JSON.stringify(expected)}`);
    },
    builds: () => e.hv.count('createRouterVm'),
  };
}

/**
 * 装好网络之后先跑满一个"两次重建的最小间隔"的检查（地址不变，什么都不该发生）：规格没说启动时的安装算不算一次重建，
 * 这样之后的用例不管实现怎么算都不受这个间隔影响。
 */
async function passMinInterval(a: AddressEnv, expected: string[]): Promise<void> {
  for (let t = 0; t < ROUTER_REBUILD_MIN_INTERVAL_MS; t += ADDRESS_CHECK_MS) await a.check(expected);
  expect(a.builds(), '地址没变时检查不重建路由 VM').toBe(1);
}

/** 等因地址变化的重建完成：createRouterVm 调用数到 n，网络 ready、丢弃名单是 drop。 */
async function waitRebuilt(a: AddressEnv, n: number, drop: string[]): Promise<void> {
  const deadline = Date.now() + INFRA_WAIT_MS;
  while (a.builds() < n) {
    if (Date.now() > deadline) throw new Error(`${INFRA_WAIT_MS} ms 内路由 VM 没有被重建（createRouterVm 调用 ${a.builds()} 次，期望 ${n} 次）`);
    await sleep(POLL_MS);
  }
  await waitInfra(
    a.env.s,
    (st) => st.network.state === 'ready' && JSON.stringify(st.network.dropAddresses) === JSON.stringify(drop),
    `network ready, dropAddresses = ${JSON.stringify(drop)}`,
  );
}

/** "没有重建"：没有可等的事件，看一段时间里 createRouterVm 没有再被调用。 */
async function expectNotRebuilt(a: AddressEnv, n: number, why: string): Promise<void> {
  await sleep(NO_RETRY_OBSERVE_MS);
  expect(a.builds(), why).toBe(n);
}

const isRebuilt = (r: Rec): boolean => r.cat === 'admin' && r.action === 'infra.router_rebuilt';

describe('host-infra / 宿主机的公网地址进丢弃名单', () => {
  test(
    'host-infra / 宿主机的公网地址进丢弃名单 / 宿主机有公网地址',
    async () => {
      env = await startInfraEnv({ mode: 'succeed', existingSwitch: false, networkInterfaces: () => interfacesWithPublic(OLD) });
      const net = await waitNetworkReady(env.s);
      expect(readRouterSeed(env.hv).hostPublic, '交给网络安装的丢弃地址里有它').toEqual([OLD]);
      expect(net.dropAddresses, 'GET infra 的网络状态里列出了它').toEqual([OLD]);
      expect((await infraState(env.s)).hostAddresses, '宿主机公网地址').toEqual([OLD]);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 宿主机的公网地址进丢弃名单 / 只有私有地址',
    async () => {
      env = await startInfraEnv({
        mode: 'succeed',
        existingSwitch: false,
        networkInterfaces: () => ({
          'Loopback Pseudo-Interface 1': [ipv4('127.0.0.1', true)],
          Ethernet: [ipv4('192.168.1.10')],
          'vEthernet (Default Switch)': [ipv4('172.20.0.1')],
        }),
      });
      const net = await waitNetworkReady(env.s);
      expect(readRouterSeed(env.hv).hostPublic, '交给网络安装的丢弃地址是空的').toEqual([]);
      expect(net.dropAddresses).toEqual([]);
      expect((await infraState(env.s)).hostAddresses).toEqual([]);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 宿主机的公网地址进丢弃名单 / 公网地址变了',
    async () => {
      const a = await startAddressEnv(OLD);
      const { s, hv, m } = a.env;
      await waitNetworkReady(s);
      expect(readRouterSeed(hv).hostPublic, '前提：装网络时丢弃的是旧地址').toEqual([OLD]);
      await passMinInterval(a, [OLD]);

      a.setAddress(NEW);
      await a.check([NEW]);
      await expectNotRebuilt(a, 1, '第一次看到新地址时不重建');
      await a.check([NEW]);
      await waitRebuilt(a, 2, [NEW]);
      expect(readRouterSeed(hv).hostPublic, '新的丢弃地址是新地址').toEqual([NEW]);

      // 只重建一次：之后地址不变，再检查也不重建
      await a.check([NEW]);
      await expectNotRebuilt(a, 2, '路由 VM 只被重建一次');

      const recs = await waitAudit(m, (rs) => rs.some(isRebuilt), 'infra.router_rebuilt 的管理操作');
      const hits = recs.filter(isRebuilt);
      expect(hits, '审计里有一条 infra.router_rebuilt').toHaveLength(1);
      expect(hits[0]!.kind).toBe('admin');
      expect(hits[0]!.actor, '操作者是系统（actor 为 null）').toBeNull();
      const detail = JSON.stringify(hits[0]!.detail ?? null);
      expect(detail, '记录里有旧地址').toContain(OLD);
      expect(detail, '记录里有新地址').toContain(NEW);
    },
    ADDRESS_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 宿主机的公网地址进丢弃名单 / 地址来回变',
    async () => {
      const a = await startAddressEnv(OLD);
      const { s, hv, m } = a.env;
      await waitNetworkReady(s);
      await passMinInterval(a, [OLD]);

      a.setAddress(NEW);
      await a.check([NEW]);
      a.setAddress(OLD);
      await a.check([OLD]);
      await a.check([OLD]);
      await expectNotRebuilt(a, 1, '地址来回变时不重建');
      expect(readRouterSeed(hv).hostPublic).toEqual([OLD]);
      expect((await auditRecords(m)).filter(isRebuilt), '没有 infra.router_rebuilt 的记录').toEqual([]);
    },
    ADDRESS_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 宿主机的公网地址进丢弃名单 / 刚重建过',
    async () => {
      const a = await startAddressEnv(OLD);
      const { s, hv } = a.env;
      await waitNetworkReady(s);
      await passMinInterval(a, [OLD]);

      // 第一次因地址变化重建，记下那时的时刻
      a.setAddress(NEW);
      await a.check([NEW]);
      await a.check([NEW]);
      const rebuiltAt = a.clock.now();
      await waitRebuilt(a, 2, [NEW]);

      // 重建后 1 分钟地址又变了，之后连续两次检查相同：不到 5 分钟不重建
      a.setAddress(NEWER);
      while (a.clock.now() + ADDRESS_CHECK_MS < rebuiltAt + ROUTER_REBUILD_MIN_INTERVAL_MS) {
        await a.check([NEWER]);
        await expectNotRebuilt(a, 2, `距上次重建 ${(a.clock.now() - rebuiltAt) / 60_000} 分钟，不该再重建`);
      }
      expect(readRouterSeed(hv).hostPublic, '还没重建：丢弃的仍是上次的地址').toEqual([NEW]);

      // 满 5 分钟的那次检查：重建
      await a.check([NEWER]);
      expect(a.clock.now() - rebuiltAt, '前提：距上次重建满 5 分钟').toBe(ROUTER_REBUILD_MIN_INTERVAL_MS);
      await waitRebuilt(a, 3, [NEWER]);
      expect(readRouterSeed(hv).hostPublic).toEqual([NEWER]);
    },
    ADDRESS_TEST_TIMEOUT_MS,
  );

  // 审查意见 F6：因地址变化的重建失败了，也算一次重建，下一次要等满 5 分钟（否则约每 2 分钟拆装一次、告警刷屏）
  test(
    'host-infra / 宿主机的公网地址进丢弃名单：因地址重建失败后，下一次也等满 5 分钟（审查意见 F6）',
    async () => {
      const a = await startAddressEnv(OLD);
      const { s, hv } = a.env;
      await waitNetworkReady(s);
      await passMinInterval(a, [OLD]);

      // 地址变了，连续两次相同：重建，但建路由 VM 失败
      hv.failNext('createRouterVm', 'hyperv');
      a.setAddress(NEW);
      await a.check([NEW]);
      await a.check([NEW]);
      const attemptAt = a.clock.now();
      const deadline = Date.now() + INFRA_WAIT_MS;
      while (a.builds() < 2) {
        if (Date.now() > deadline) throw new Error(`${INFRA_WAIT_MS} ms 内没有因地址变化去重建路由 VM`);
        await sleep(POLL_MS);
      }
      await waitInfra(s, (st) => st.network.state === 'failed', 'network failed（重建失败）');

      // 地址一直是新的：距上次重建（失败的那次）不到 5 分钟不再重建
      while (a.clock.now() + ADDRESS_CHECK_MS < attemptAt + ROUTER_REBUILD_MIN_INTERVAL_MS) {
        await a.check([NEW]);
        await expectNotRebuilt(a, 2, `距上次（失败的）重建 ${(a.clock.now() - attemptAt) / 60_000} 分钟，不该再重建`);
      }

      // 满 5 分钟的那次检查：再重建，这次成功
      await a.check([NEW]);
      expect(a.clock.now() - attemptAt, '前提：距上次重建满 5 分钟').toBe(ROUTER_REBUILD_MIN_INTERVAL_MS);
      await waitRebuilt(a, 3, [NEW]);
      expect(readRouterSeed(hv).hostPublic).toEqual([NEW]);
    },
    ADDRESS_TEST_TIMEOUT_MS,
  );
});
