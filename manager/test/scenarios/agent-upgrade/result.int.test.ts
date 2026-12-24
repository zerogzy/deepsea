// 场景测试：agent-upgrade / 升级的结果和失败后的处理（管理端这一侧，集成层）
// 依据：p3b-vm-access 的 specs/agent-upgrade「升级的结果和失败后的处理」，design.md 决策 9「管理端」。
//
// 中转端用原始连接扮演（helpers.ts 的 FakeAgent）。"成功"＝commit 之后断开、用同一凭据重新连上，报目标版本（重连时管理端立即取一次）；
// "失败"＝commit 之后断开、ROLLBACK_MS 后以旧版本重新连上（升级脚本退回），报 lastUpgrade；没有 lastUpgrade 时推过 commit 后
// 180 秒（failAfterCommit）。
// 审计读 audit-log/helpers.ts 的 auditRecords（管理操作 vm.upgrade，开始和结果各一条，自动的 actor 为 null 即 system）。
import { afterEach, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { getVm } from '../vm-health/helpers.ts';
import {
  addAgent,
  alertsOf,
  CASE_MS,
  failAfterCommit,
  failThreeTimes,
  nextPoll,
  OLD_VERSION,
  results,
  ROLLBACK_MS,
  settle,
  setup,
  starts,
  waitAnyBegin,
  waitCommit,
  waitUpgrade,
  waitUpgradeAudits,
  waitVmCond,
  WAIT_MS,
} from './helpers.ts';
import type { Ctx, UpgradeBehavior } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function start(): Promise<Ctx> {
  const ctx = await setup();
  tm = ctx.m;
  return ctx;
}

const iso = (ms: number): string => new Date(ms).toISOString();

describe('agent-upgrade / 升级的结果和失败后的处理 / 升级成功', () => {
  test(
    '一台 VM 升级后重新连上，报的版本是目标版本：后台这台 VM 显示新版本，最近一次升级的结果是成功；审计里有 vm.upgrade 的开始和成功两条，操作者是 system',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const startedAt = ctx.clock.now();
      await waitCommit(ctx, a.vmId);

      // 升级脚本重启了服务：断开、以新版本重新连上
      a.report(ctx.pkg!.version);
      await a.reconnect();
      // 重连时管理端立即取一次健康信息、判成功（审查意见 F1）
      const reconnectAt = ctx.clock.now();
      await nextPoll(ctx, [a]);
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.agentVersion).toBe(ctx.pkg!.version);
      expect(vm.upToDate).toBe(true);
      expect(vm.upgrade).toEqual({
        target: ctx.pkg!.version,
        phase: 'done',
        startedAt: iso(startedAt),
        finishedAt: iso(reconnectAt),
        ok: true,
        reason: null,
        failures: 0,
      });

      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(recs).toHaveLength(2);
      expect(recs[0]).toMatchObject({ actor: null, action: 'vm.upgrade', outcome: 'started', detail: { target: ctx.pkg!.version, phase: 'start', reason: null } });
      expect(recs[1]).toMatchObject({ actor: null, action: 'vm.upgrade', outcome: 'ok', detail: { target: ctx.pkg!.version, phase: 'result', reason: null } });

      // 之后的健康检查不再升级
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades(a.vmId).filter((e) => e.method === 'agent.upgrade.begin')).toHaveLength(1);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 升级后还是旧版本', () => {
  test(
    '一台 VM 在 commit 之后 180 秒报的仍是旧版本，lastUpgrade.reason 为 no_connect：后台这台 VM 最近一次升级的结果是失败，原因 no_connect；审计里有一条失败的 vm.upgrade',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const commit = await waitCommit(ctx, a.vmId);
      await failAfterCommit(ctx, a, commit.at, 'no_connect');

      // 退回的旧版本重新连上（commit 后 ROLLBACK_MS，在 180 秒期限之内）时就判失败，不等满期限（审查意见 F1）；
      // 再推过期限：结果不变
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.agentVersion).toBe(OLD_VERSION);
      expect(vm.upToDate).toBe(false);
      expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'done', ok: false, reason: 'no_connect', failures: 1, startedAt: iso(commit.at) });
      expect(vm.upgrade.finishedAt).toBe(iso(commit.at + ROLLBACK_MS));
      await ctx.clock.advanceAsync(commit.at + WAIT_MS + 1_000 - ctx.clock.now());
      await settle();
      expect((await getVm(ctx.s, a.vmId)).upgrade).toEqual(vm.upgrade);

      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(starts(recs)).toHaveLength(1);
      expect(results(recs)).toHaveLength(1);
      expect(results(recs)[0]).toMatchObject({ actor: null, outcome: 'no_connect', detail: { target: ctx.pkg!.version, phase: 'result', reason: 'no_connect' } });
    },
    CASE_MS,
  );

  test(
    '补充（决策 9）：commit 之后 180 秒仍是旧版本、中转端没报 lastUpgrade：失败，原因 timeout',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const commit = await waitCommit(ctx, a.vmId);
      await failAfterCommit(ctx, a, commit.at, null);
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.upgrade).toMatchObject({ ok: false, reason: 'timeout', failures: 1 });
      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(results(recs)[0]).toMatchObject({ actor: null, outcome: 'timeout', detail: { phase: 'result', reason: 'timeout' } });
    },
    CASE_MS,
  );

  test(
    '补充（决策 9）：commit 之后不到 180 秒仍报旧版本不算结果（还在等）',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const commit = await waitCommit(ctx, a.vmId);
      // 不断开，60、120 秒的健康检查都报旧版本
      await nextPoll(ctx, [a]);
      await nextPoll(ctx, [a]);
      await ctx.clock.advanceAsync(commit.at + WAIT_MS - 1_000 - ctx.clock.now());
      await settle();
      const vm = await getVm(ctx.s, a.vmId);
      expect(vm.upgrade).toMatchObject({ phase: 'waiting', ok: null, finishedAt: null });
      expect(results(await waitUpgradeAudits(ctx.m, a.vmId, 1))).toEqual([]);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 连续三次失败', () => {
  test(
    '一台 VM 对同一个目标版本连续失败 3 次：告警列表里有一条 upgrade_failed，对象是这台 VM；之后的健康检查不再对它发起自动升级',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      const lastCommit = await failThreeTimes(ctx, a);

      const vm = await getVm(ctx.s, a.vmId);
      expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'done', ok: false, reason: 'no_connect', failures: 3 });
      let alerts = await alertsOf(ctx.s, 'upgrade_failed', a.vmId);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: 'upgrade_failed', vmId: a.vmId, vmName: 'vm-a', resolvedAt: null, detail: { target: ctx.pkg!.version, reason: 'no_connect' } });
      expect(results(await waitUpgradeAudits(ctx.m, a.vmId, 6))).toHaveLength(3);

      // 第 3 次失败之后的两次健康检查（commit 后 ROLLBACK_MS + 60、+ 120 秒）：不再发起，也不再告警
      expect(ctx.clock.now()).toBe(lastCommit + ROLLBACK_MS);
      await nextPoll(ctx, [a]);
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades(a.vmId).filter((e) => e.method === 'agent.upgrade.begin')).toHaveLength(3);
      alerts = await alertsOf(ctx.s, 'upgrade_failed', a.vmId);
      expect(alerts).toHaveLength(1);
      expect((await getVm(ctx.s, a.vmId)).upgrade).toMatchObject({ phase: 'done', failures: 3 });
    },
    CASE_MS,
  );

  test(
    '补充（决策 9）：前两次失败不告警，失败之后的下一次健康检查自动再试',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const c1 = await waitCommit(ctx, a.vmId, 1);
      await failAfterCommit(ctx, a, c1.at, 'no_connect');
      await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.failures === 1, 'failure #1');
      expect(await alertsOf(ctx.s, 'upgrade_failed', a.vmId)).toEqual([]);
      await nextPoll(ctx, [a]);
      await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin', 2);
    },
    CASE_MS,
  );
});

/** 两台 VM 都要升级，先收到 begin 的那台按 drop 掉线，另一台照常。 */
async function dropWhileSending(drop: 'drop_on_begin' | 'drop_on_chunk'): Promise<void> {
  const ctx = await start();
  const a = await addAgent(ctx, 'vm-a');
  const b = await addAgent(ctx, 'vm-b');
  let dropped = false;
  const behavior = (): UpgradeBehavior => {
    if (dropped) return 'answer';
    dropped = true;
    return drop;
  };
  a.onUpgrade = behavior;
  b.onUpgrade = behavior;

  await nextPoll(ctx, [a, b]);
  const firstId = await waitAnyBegin(ctx);
  const secondId = firstId === a.vmId ? b.vmId : a.vmId;

  // 不推时钟：掉线本身就让这次失败
  const vm = await waitVmCond(ctx.s, firstId, (v) => v.upgrade?.phase === 'done', 'dropped upgrade done');
  expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, ok: false, reason: 'agent_offline', failures: 1 });
  const recs = await waitUpgradeAudits(ctx.m, firstId, 2);
  expect(results(recs)).toHaveLength(1);
  expect(results(recs)[0]).toMatchObject({ actor: null, outcome: 'agent_offline', detail: { phase: 'result', reason: 'agent_offline' } });

  // 前提：断开的时机对
  const firstUps = ctx.log.upgrades(firstId).map((e) => e.method);
  expect(firstUps).toEqual(drop === 'drop_on_begin' ? ['agent.upgrade.begin'] : ['agent.upgrade.begin', 'agent.upgrade.chunk']);

  // 队列接着处理下一台
  await waitCommit(ctx, secondId);
}

describe('agent-upgrade / 升级的结果和失败后的处理 / 传包时掉线', () => {
  test(
    '管理端正在给一台 VM 传升级包（收到 begin 后），它的中转端断开：这次升级记为失败，原因 agent_offline；队列接着处理下一台',
    () => dropWhileSending('drop_on_begin'),
    CASE_MS,
  );

  test(
    '管理端正在给一台 VM 传升级包（收到第一个 chunk 后），它的中转端断开：这次升级记为失败，原因 agent_offline；队列接着处理下一台',
    () => dropWhileSending('drop_on_chunk'),
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 补充：中转端回的失败原因（审查意见 F13）', () => {
  /** commit 回 code、data 这个错误：等这次升级有了结果，返回后台的记录和结果那条审计。 */
  async function failWith(code: string, data: unknown): Promise<{ upgrade: any; result: any }> {
    const ctx = await start();
    const a = await addAgent(ctx, 'vm-a');
    a.upgradeError = { method: 'agent.upgrade.commit', code, data };
    await nextPoll(ctx, [a]);
    await waitCommit(ctx, a.vmId);
    const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
    const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
    expect(results(recs)).toHaveLength(1);
    return { upgrade: vm.upgrade, result: results(recs)[0] };
  }

  test(
    'UPGRADE_FAILED 的 data.reason 不在规定的列表里（任意字符串）：原因记 unknown，数据库、审计里都没有那个字符串',
    async () => {
      const evil = 'x'.repeat(300) + '\n<script>';
      const { upgrade, result } = await failWith('UPGRADE_FAILED', { reason: evil });
      expect(upgrade).toMatchObject({ ok: false, reason: 'unknown', failures: 1 });
      expect(result).toMatchObject({ outcome: 'unknown', detail: { phase: 'result', reason: 'unknown' } });
      expect(JSON.stringify([upgrade, result])).not.toContain('xxxxxxxxxx');
    },
    CASE_MS,
  );

  test(
    'UPGRADE_FAILED 的 data.reason 在列表里（bad_package）：原因照记',
    async () => {
      const { upgrade, result } = await failWith('UPGRADE_FAILED', { reason: 'bad_package' });
      expect(upgrade).toMatchObject({ ok: false, reason: 'bad_package' });
      expect(result).toMatchObject({ outcome: 'bad_package', detail: { reason: 'bad_package' } });
    },
    CASE_MS,
  );

  test(
    '别的错误码带了 data.reason：原因取错误码，不取 data.reason',
    async () => {
      const { upgrade, result } = await failWith('INTERNAL', { reason: 'bad_package' });
      expect(upgrade).toMatchObject({ ok: false, reason: 'INTERNAL' });
      expect(result).toMatchObject({ outcome: 'INTERNAL', detail: { reason: 'INTERNAL' } });
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 补充：begin 回 busy 不算失败（审查意见 F3）', () => {
  test(
    '中转端上一次升级还没收尾，begin 连续回 UPGRADE_FAILED busy：每次记为没开始（ok 为 null），连续失败次数不加、不告警；之后的健康检查照常再试，busy 过去后正常升级',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      a.upgradeError = { method: 'agent.upgrade.begin', code: 'UPGRADE_FAILED', data: { reason: 'busy' } };
      for (const n of [1, 2, 3, 4]) {
        await nextPoll(ctx, [a]);
        await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin', n);
        const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', `busy #${n} done`);
        expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'done', ok: null, reason: 'busy', failures: 0 });
        const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2 * n);
        expect(results(recs)[n - 1]).toMatchObject({ actor: null, outcome: 'skipped', detail: { phase: 'result', reason: 'busy' } });
      }
      // 前提：begin 之后没有传包
      expect(ctx.log.upgrades(a.vmId).filter((e) => e.method === 'agent.upgrade.chunk')).toEqual([]);
      expect(await alertsOf(ctx.s, 'upgrade_failed', a.vmId)).toEqual([]);

      a.upgradeError = null;
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      expect((await getVm(ctx.s, a.vmId)).upgrade).toMatchObject({ phase: 'waiting', failures: 0 });
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 补充：管理端在升级中途重启（审查意见 F10）', () => {
  test(
    '在等新版本（waiting）时管理端重启，这台记的仍是旧版本：启动后这次升级收尾为失败，原因 interrupted，连续失败次数不加；审计有一条结果',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'waiting', 'upgrade waiting');

      await ctx.m.restart();
      const s = await ctx.m.adminSession();
      const vm = await getVm(s, a.vmId);
      expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'done', ok: false, reason: 'interrupted', failures: 0 });
      expect(vm.upgrade.finishedAt).not.toBeNull();
      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(results(recs)).toHaveLength(1);
      expect(results(recs)[0]).toMatchObject({ actor: null, outcome: 'interrupted', detail: { target: ctx.pkg!.version, phase: 'result', reason: 'interrupted' } });
      expect(await alertsOf(s, 'upgrade_failed', a.vmId)).toEqual([]);
    },
    CASE_MS,
  );

  test(
    '在等新版本时管理端重启，这台记下的版本已经是目标版本（健康信息存下了、还没来得及判结果）：启动后这次升级收尾为成功',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'waiting', 'upgrade waiting');
      // 模拟健康信息已经存下、管理端在判结果之前退出
      ctx.m.store.vms.update(a.vmId, { agentVersion: ctx.pkg!.version });

      await ctx.m.restart();
      const s = await ctx.m.adminSession();
      const vm = await getVm(s, a.vmId);
      expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'done', ok: true, reason: null, failures: 0 });
      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(results(recs)[0]).toMatchObject({ actor: null, outcome: 'ok', detail: { phase: 'result', reason: null } });
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 升级的结果和失败后的处理 / 补充：重连后立即判结果（审查意见 F1）', () => {
  test(
    '升级脚本重启了中转端，新版本重新连上：管理端立即取一次健康信息、记成功，不等 60 秒后的健康检查',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      await ctx.clock.advanceAsync(20_000); // 装依赖、重启
      a.report(ctx.pkg!.version);
      await a.reconnect();
      const reconnectAt = ctx.clock.now();
      // 不推时钟
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.upgrade).toMatchObject({ ok: true, reason: null, failures: 0, finishedAt: iso(reconnectAt) });
      expect(vm.agentVersion).toBe(ctx.pkg!.version);
      expect(vm.healthAt).toBe(iso(reconnectAt));
    },
    CASE_MS,
  );

  test(
    '新版本连不回、脚本等满 120 秒后退回并重启：旧版本重新连上时报 lastUpgrade no_connect，管理端立即记失败 no_connect（在 180 秒期限之内）',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const commit = await waitCommit(ctx, a.vmId);
      await a.drop();
      await ctx.clock.advanceAsync(125_000); // 脚本等 120 秒、退回、重启
      a.report(OLD_VERSION, { version: ctx.pkg!.version, ok: false, reason: 'no_connect', at: iso(ctx.clock.now()) });
      await a.connect();
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.upgrade).toMatchObject({ ok: false, reason: 'no_connect', failures: 1, finishedAt: iso(commit.at + 125_000) });
    },
    CASE_MS,
  );

  test(
    '装依赖失败（中转端没重启）：下一次健康检查报 lastUpgrade install_failed，管理端立即记失败 install_failed，不等满 180 秒',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      a.report(OLD_VERSION, { version: ctx.pkg!.version, ok: false, reason: 'install_failed', at: iso(ctx.clock.now()) });
      await nextPoll(ctx, [a]);
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done', 'upgrade done');
      expect(vm.upgrade).toMatchObject({ ok: false, reason: 'install_failed', failures: 1, finishedAt: iso(ctx.clock.now()) });
    },
    CASE_MS,
  );

  test(
    '上一次失败的 lastUpgrade（同一个目标版本）在这一次升级里不当作结果：中转端还没重启时健康检查报的仍是它，这一次接着等',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      const stale = { version: ctx.pkg!.version, ok: false, reason: 'install_failed', at: iso(ctx.clock.now()) };
      a.report(OLD_VERSION, stale);
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);
      await nextPoll(ctx, [a]);
      await settle();
      const vm = await getVm(ctx.s, a.vmId);
      expect(vm.health.lastUpgrade).toEqual(stale);
      expect(vm.upgrade).toMatchObject({ phase: 'waiting', ok: null });
    },
    CASE_MS,
  );
});
