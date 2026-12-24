// 场景测试：agent-upgrade / 立即升级（管理端这一侧，集成层）
// 依据：p3b-vm-access 的 specs/agent-upgrade「立即升级」，design.md 决策 9「管理端」（POST /admin/api/vms/:id/upgrade：
// 202 {}；409 agent_offline / up_to_date / upgrade_in_progress / unsupported；升级功能关闭时 503 upgrade_unavailable）。
//
// 中转端用原始连接扮演（helpers.ts 的 FakeAgent）。管理员是测试管理端默认的 admin。
import { afterEach, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { getVm } from '../vm-health/helpers.ts';
import {
  addAgent,
  CASE_MS,
  failThreeTimes,
  nextPoll,
  results,
  session,
  settle,
  setup,
  starts,
  upgradeNow,
  waitCommit,
  waitUntil,
  waitUpgrade,
  waitUpgradeAudits,
  waitVmCond,
} from './helpers.ts';
import type { Ctx } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function start(pkg?: Parameters<typeof setup>[0]): Promise<Ctx> {
  const ctx = pkg === undefined ? await setup() : await setup(pkg);
  tm = ctx.m;
  return ctx;
}

const isAdmin = (actor: any): boolean => actor !== null && typeof actor?.id === 'number' && actor?.username === 'admin';

describe('agent-upgrade / 立即升级 / 有对话在跑时立即升级', () => {
  test(
    '一台 VM 有会话在 running，报的版本和管理端的不同，管理员 admin 点"立即升级"：返回 202；管理端对它发起升级；审计里的 vm.upgrade 操作者是 admin',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      a.sessions = [session('s-run', 'running')];
      await nextPoll(ctx, [a]);
      await settle();
      // 前提：自动升级因为有对话在跑没有发起
      expect(ctx.log.upgrades(a.vmId)).toEqual([]);

      const res = await upgradeNow(ctx.s, a.vmId);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      expect(res.body).toEqual({});
      // 不等下一次健康检查、不看会话
      const begin = await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin');
      expect(begin.params.version).toBe(ctx.pkg!.version);
      await waitCommit(ctx, a.vmId);

      // 走完：以新版本重新连上
      a.report(ctx.pkg!.version);
      await a.reconnect();
      await nextPoll(ctx, [a]);
      await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.ok === true, 'upgrade ok');

      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 2);
      expect(starts(recs)).toHaveLength(1);
      expect(results(recs)).toHaveLength(1);
      expect(isAdmin(starts(recs)[0]!.actor), JSON.stringify(starts(recs)[0]!.actor)).toBe(true);
      expect(isAdmin(results(recs)[0]!.actor), JSON.stringify(results(recs)[0]!.actor)).toBe(true);
      expect(starts(recs)[0]).toMatchObject({ outcome: 'started', detail: { target: ctx.pkg!.version, phase: 'start' } });
      expect(results(recs)[0]).toMatchObject({ outcome: 'ok', detail: { target: ctx.pkg!.version, phase: 'result', reason: null } });
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 立即升级 / 已经是最新', () => {
  test(
    '一台 VM 报的版本和管理端的相同，管理员点"立即升级"：返回 409，error 为 up_to_date',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a', null);
      a.report(ctx.pkg!.version);
      await nextPoll(ctx, [a]);
      const res = await upgradeNow(ctx.s, a.vmId);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('up_to_date');
      await settle();
      expect(ctx.log.upgrades()).toEqual([]);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 立即升级 / 不在线', () => {
  test(
    '一台 VM 的中转端不在线，管理员点"立即升级"：返回 409，error 为 agent_offline',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      // 有对话在跑，自动升级不发起；先报过旧版本，再断开
      a.sessions = [session('s-run', 'running')];
      await nextPoll(ctx, [a]);
      await a.drop();
      expect((await getVm(ctx.s, a.vmId)).online).toBe(false);

      const res = await upgradeNow(ctx.s, a.vmId);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('agent_offline');
      expect(ctx.log.upgrades()).toEqual([]);
      expect(await waitUpgradeAudits(ctx.m, a.vmId, 0)).toEqual([]);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 立即升级 / 三次失败之后手动再试', () => {
  test(
    '一台 VM 已经因连续失败停止自动重试，管理员点"立即升级"：返回 202，管理端再发起一次升级',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await failThreeTimes(ctx, a);
      // 前提：已经停止自动重试
      expect((await getVm(ctx.s, a.vmId)).upgrade).toMatchObject({ phase: 'done', ok: false, failures: 3 });

      const res = await upgradeNow(ctx.s, a.vmId);
      expect(res.status, JSON.stringify(res.body)).toBe(202);
      const begin = await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin', 4);
      expect(begin.params.version).toBe(ctx.pkg!.version);
      await waitCommit(ctx, a.vmId, 4);
      const recs = await waitUpgradeAudits(ctx.m, a.vmId, 7);
      expect(starts(recs)).toHaveLength(4);
      expect(isAdmin(starts(recs)[3]!.actor), JSON.stringify(starts(recs)[3]!.actor)).toBe(true);
      expect(starts(recs).slice(0, 3).every((r) => r.actor === null)).toBe(true);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 立即升级 / 管理端算不出版本', () => {
  test(
    '管理端不在 git 检出里运行（upgradePackage 返回 null），管理员点"立即升级"：返回 503，error 为 upgrade_unavailable；自动升级也不发起',
    async () => {
      const ctx = await start(null);
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      const res = await upgradeNow(ctx.s, a.vmId);
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('upgrade_unavailable');
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades()).toEqual([]);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 立即升级 / 补充：其他 409', () => {
  test(
    '补充（决策 9）：正在升级时点"立即升级"返回 409 upgrade_in_progress；没报版本的 VM 返回 409 unsupported',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      const b = await addAgent(ctx, 'vm-b', null);
      await nextPoll(ctx, [a, b]);
      await waitCommit(ctx, a.vmId);
      // a 在等新版本
      const busy = await upgradeNow(ctx.s, a.vmId);
      expect(busy.status).toBe(409);
      expect(busy.body.error).toBe('upgrade_in_progress');

      const none = await upgradeNow(ctx.s, b.vmId);
      expect(none.status).toBe(409);
      expect(none.body.error).toBe('unsupported');
      await settle();
      expect(ctx.log.upgrades(b.vmId)).toEqual([]);
      await waitUntil(() => ctx.log.upgrades(a.vmId).filter((e) => e.method === 'agent.upgrade.begin').length === 1, 'a begun once');
    },
    CASE_MS,
  );
});
