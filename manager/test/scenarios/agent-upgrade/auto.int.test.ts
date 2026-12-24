// 场景测试：agent-upgrade / 自动升级不打断对话（管理端这一侧，集成层）
// 依据：p3b-vm-access 的 specs/agent-upgrade「自动升级不打断对话」，design.md 决策 9「管理端」「协议」。
//
// 中转端用原始连接扮演（helpers.ts 的 FakeAgent），测试自己回 agent.health、mgr 的 session.list 和 agent.upgrade.*；
// 管理端这份的包是假的（600 KiB 随机字节，版本是它的 SHA-256 前 16 位），时间用假时钟推。
// "发起升级"以中转端收到 agent.upgrade.begin 为准；"没有发起"是没收到任何 agent.upgrade.*。
import { afterEach, describe, expect, test } from 'vitest';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { getVm } from '../vm-health/helpers.ts';
import {
  addAgent,
  CASE_MS,
  CHUNK_BYTES,
  nextPoll,
  OLD_VERSION,
  session,
  setAuto,
  settle,
  setup,
  sha256hex,
  waitAnyBegin,
  waitCommit,
  waitUntil,
  waitUpgrade,
  waitVmCond,
} from './helpers.ts';
import type { Ctx, FakeAgent } from './helpers.ts';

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

/** 这台 VM 在第 k 次（从 1 数）agent.health 之后、下一个 agent.upgrade.begin 之前，有没有收到 mgr 的 session.list。 */
function listedBetweenHealthAndBegin(ctx: Ctx, vmId: string, k: number): boolean {
  const ev = ctx.log.events.filter((e) => e.vmId === vmId);
  const hIdx = ev.map((e, i) => (e.method === 'agent.health' ? i : -1)).filter((i) => i >= 0)[k - 1];
  if (hIdx === undefined) return false;
  const bRel = ev.slice(hIdx + 1).findIndex((e) => e.method === 'agent.upgrade.begin');
  const end = bRel < 0 ? ev.length : hIdx + 1 + bRel;
  return ev.slice(hIdx + 1, end).some((e) => e.method === 'session.list');
}

describe('agent-upgrade / 自动升级不打断对话 / 版本不同、没有对话在跑', () => {
  test(
    '一台在线的 VM 报的版本和管理端的不同，会话都不在 running：健康检查之后管理端以 mgr 查 session.list，接着对它发起升级（begin 的 version、size、sha256 是管理端这份的包）',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      a.sessions = [session('s-idle', 'idle'), session('s-dormant', 'dormant'), session('s-ended', 'ended')];

      // 连上不到 60 秒，还没有健康信息，不升级
      await settle();
      expect(ctx.log.upgrades()).toEqual([]);

      await nextPoll(ctx, [a]);
      const begin = await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin');
      expect(begin.params).toEqual({ version: ctx.pkg!.version, size: ctx.pkg!.tar.length, sha256: sha256hex(ctx.pkg!.tar) });
      // 发起之前查过会话（不打断对话）
      expect(listedBetweenHealthAndBegin(ctx, a.vmId, 1)).toBe(true);

      await waitCommit(ctx, a.vmId);
      const vm = await waitVmCond(ctx.s, a.vmId, (v) => v.upgrade?.phase === 'waiting', 'upgrade waiting');
      expect(vm.agentVersion).toBe(OLD_VERSION);
      expect(vm.upToDate).toBe(false);
      expect(vm.upgrade).toMatchObject({ target: ctx.pkg!.version, phase: 'waiting', finishedAt: null, ok: null, reason: null });
      expect(vm.upgrade.startedAt).toBe(new Date(ctx.clock.now()).toISOString());
    },
    CASE_MS,
  );

  test(
    '补充（决策 9）：chunk 每块不超过 256 KiB、offset 从 0 连续、拼起来等于包；begin 的 size、sha256 和拼出来的对得上；chunk 全部发完才 commit',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await nextPoll(ctx, [a]);
      await waitCommit(ctx, a.vmId);

      const ups = ctx.log.upgrades(a.vmId);
      expect(ups[0]!.method).toBe('agent.upgrade.begin');
      expect(ups[ups.length - 1]!.method).toBe('agent.upgrade.commit');
      expect(ups.filter((e) => e.method === 'agent.upgrade.abort')).toEqual([]);
      const chunks = ups.slice(1, -1);
      expect(chunks.every((e) => e.method === 'agent.upgrade.chunk')).toBe(true);
      // 600 KiB 按 256 KiB 一块：3 块
      expect(chunks).toHaveLength(Math.ceil(ctx.pkg!.tar.length / CHUNK_BYTES));

      let offset = 0;
      const parts: Buffer[] = [];
      for (const c of chunks) {
        expect(c.params.offset).toBe(offset);
        const data = Buffer.from(c.params.data as string, 'base64');
        expect(data.length).toBeGreaterThan(0);
        expect(data.length).toBeLessThanOrEqual(CHUNK_BYTES);
        parts.push(data);
        offset += data.length;
      }
      const joined = Buffer.concat(parts);
      expect(joined.equals(ctx.pkg!.tar)).toBe(true);
      expect(ups[0]!.params.size).toBe(joined.length);
      expect(ups[0]!.params.sha256).toBe(sha256hex(joined));
      expect(Buffer.concat(a.received).equals(ctx.pkg!.tar)).toBe(true);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 有对话在跑', () => {
  test(
    '一台在线的 VM 报的版本和管理端的不同，有一个会话在 running：管理端没有对它调用任何 agent.upgrade.*；那一轮结束后的下一次健康检查，管理端发起升级',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      a.sessions = [session('s-idle', 'idle'), session('s-run', 'running')];

      await nextPoll(ctx, [a]);
      // 前提：健康检查之后查过会话（看到了 running）
      await waitUntil(() => listedBetweenHealthAndBegin(ctx, a.vmId, 1), 'session.list after health');
      await settle();
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades(a.vmId)).toEqual([]);

      // 那一轮结束：会话回到 idle。不到下一次健康检查不发起
      a.sessions = [session('s-idle', 'idle'), session('s-run', 'idle')];
      await settle();
      expect(ctx.log.upgrades(a.vmId)).toEqual([]);

      await nextPoll(ctx, [a]);
      const begin = await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin');
      expect(begin.at).toBe(ctx.clock.now());
      expect(listedBetweenHealthAndBegin(ctx, a.vmId, 3)).toBe(true);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 版本相同', () => {
  test(
    '一台 VM 报的版本和管理端的相同：管理端没有发起升级；后台显示这个版本、是最新',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a', null);
      a.report(ctx.pkg!.version);
      await nextPoll(ctx, [a]);
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades()).toEqual([]);
      const vm = await getVm(ctx.s, a.vmId);
      expect(vm.agentVersion).toBe(ctx.pkg!.version);
      expect(vm.upToDate).toBe(true);
      expect(vm.upgrade).toBeNull();
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 没报版本', () => {
  test(
    '一台 VM 的 agentVersion 为 null：管理端没有发起升级；后台的版本为 null、是否最新为 null',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a', null);
      // 对照：同时在线、报了旧版本的另一台照常升级（证明"没发起"不是因为升级根本没跑）
      const b = await addAgent(ctx, 'vm-b');
      await nextPoll(ctx, [a, b]);
      await waitCommit(ctx, b.vmId);
      b.report(ctx.pkg!.version);
      await b.reconnect();
      await nextPoll(ctx, [a, b]);
      await waitVmCond(ctx.s, b.vmId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.ok === true, 'control vm upgraded');
      await nextPoll(ctx, [a, b]);
      await settle();
      expect(ctx.log.upgrades(a.vmId)).toEqual([]);
      const vm = await getVm(ctx.s, a.vmId);
      expect(vm.agentVersion).toBeNull();
      expect(vm.upToDate).toBeNull();
      expect(vm.upgrade).toBeNull();
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 关掉自动升级', () => {
  test(
    '管理员把自动升级关掉，一台空闲的 VM 报的版本和管理端的不同：管理端没有发起升级；再打开后（立即生效）下一次健康检查发起',
    async () => {
      const ctx = await start();
      const a = await addAgent(ctx, 'vm-a');
      await setAuto(ctx.s, false);
      await nextPoll(ctx, [a]);
      await nextPoll(ctx, [a]);
      await settle();
      expect(ctx.log.upgrades()).toEqual([]);

      // 反证这个"没有发起"是开关造成的：打开后（不重启）下一次健康检查就发起
      await setAuto(ctx.s, true);
      await nextPoll(ctx, [a]);
      await waitUpgrade(ctx, a.vmId, 'agent.upgrade.begin');
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 一次一台', () => {
  test(
    '三台空闲的 VM 同时需要升级：任何时刻只有一台在升级；第一台有了结果，才开始第二台',
    async () => {
      const ctx = await start();
      const agents = [await addAgent(ctx, 'vm-a'), await addAgent(ctx, 'vm-b'), await addAgent(ctx, 'vm-c')];
      const byId = new Map(agents.map((x) => [x.vmId, x]));

      await nextPoll(ctx, agents);
      const firstId = await waitAnyBegin(ctx);
      const first = byId.get(firstId)!;
      await waitCommit(ctx, firstId);
      await settle();
      // 第一台在等新版本：另两台没收到任何 agent.upgrade.*
      expect(ctx.log.upgrades().filter((e) => e.vmId !== firstId)).toEqual([]);

      // 另两台再报一次旧版本（还在排队），仍不开始
      await nextPoll(ctx, agents.filter((x) => x !== first));
      // 注意：上面推了 60 秒，第一台这次也收到了健康检查、报的仍是旧版本（还在 180 秒内，不算结果）
      await settle();
      expect(ctx.log.upgrades().filter((e) => e.vmId !== firstId)).toEqual([]);

      // 第一台成功：重新连上，下一次健康检查报目标版本
      for (const x of agents) if (x !== first) x.onUpgrade = 'drop_on_begin';
      first.report(ctx.pkg!.version);
      await first.reconnect();
      const resultMark = ctx.log.events.length;
      await nextPoll(ctx, [first]);
      await waitVmCond(ctx.s, firstId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.ok === true, 'first upgrade ok');

      // 第二台在第一台有结果之后才开始
      const secondId = await waitAnyBegin(ctx, resultMark);
      expect(secondId).not.toBe(firstId);
      const resultHealthIdx = ctx.log.events.findIndex((e, i) => i >= resultMark && e.vmId === firstId && e.method === 'agent.health');
      const secondBeginIdx = ctx.log.events.findIndex((e) => e.vmId === secondId && e.method === 'agent.upgrade.begin');
      expect(resultHealthIdx).toBeGreaterThanOrEqual(0);
      expect(secondBeginIdx).toBeGreaterThan(resultHealthIdx);

      // 第二台传包时掉线：有了结果（失败）之后才开始第三台
      await waitVmCond(ctx.s, secondId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.ok === false, 'second upgrade failed');
      const third = agents.find((x) => x.vmId !== firstId && x.vmId !== secondId)!;
      const thirdBegin = await waitUpgrade(ctx, third.vmId, 'agent.upgrade.begin');
      const thirdBeginIdx = ctx.log.events.indexOf(thirdBegin);
      expect(thirdBeginIdx).toBeGreaterThan(secondBeginIdx);
      // 第三台在此之前没收到任何 agent.upgrade.*
      expect(ctx.log.events.slice(0, thirdBeginIdx).filter((e) => e.vmId === third.vmId && e.method.startsWith('agent.upgrade.'))).toEqual([]);
    },
    CASE_MS,
  );
});

describe('agent-upgrade / 自动升级不打断对话 / 补充：排队之后条件变了（审查意见 F4）', () => {
  /**
   * 两台空闲的 VM 都要升级：等先开始的那台传完包（另一台在排队），调 change 改条件，再让先开始的那台成功。
   * 返回排着的那台和"先开始的那台有了结果"时 EventLog 的位置。
   */
  async function queuedThen(ctx: Ctx, change: (queued: FakeAgent) => Promise<void>): Promise<{ queued: FakeAgent; mark: number }> {
    const agents = [await addAgent(ctx, 'vm-a'), await addAgent(ctx, 'vm-b')];
    await nextPoll(ctx, agents);
    const firstId = await waitAnyBegin(ctx);
    const first = agents.find((x) => x.vmId === firstId)!;
    const queued = agents.find((x) => x.vmId !== firstId)!;
    await waitCommit(ctx, firstId);
    // 前提：另一台已经查过会话（空闲、排进了队列），还没开始
    await waitUntil(() => ctx.log.events.some((e) => e.vmId === queued.vmId && e.method === 'session.list'), 'queued vm listed');
    await settle();
    expect(ctx.log.upgrades(queued.vmId)).toEqual([]);

    await change(queued);
    const mark = ctx.log.events.length;
    first.report(ctx.pkg!.version);
    await first.reconnect();
    await nextPoll(ctx, [first]);
    await waitVmCond(ctx.s, firstId, (v) => v.upgrade?.phase === 'done' && v.upgrade?.ok === true, 'first upgrade ok');
    await settle();
    return { queued, mark };
  }

  test(
    '排队之后管理员关掉自动升级：轮到它时不再开始；再打开后下一次健康检查才发起',
    async () => {
      const ctx = await start();
      const { queued } = await queuedThen(ctx, () => setAuto(ctx.s, false));
      expect(ctx.log.upgrades(queued.vmId)).toEqual([]);
      expect((await getVm(ctx.s, queued.vmId)).upgrade).toBeNull();

      await setAuto(ctx.s, true);
      await nextPoll(ctx, [queued]);
      await waitUpgrade(ctx, queued.vmId, 'agent.upgrade.begin');
    },
    CASE_MS,
  );

  test(
    '排队之后这台开始了一轮对话：轮到它时重新查 session.list，看到 running 就不开始；那一轮结束后的下一次健康检查发起',
    async () => {
      const ctx = await start();
      const { queued, mark } = await queuedThen(ctx, async (q) => {
        q.sessions = [session('s-run', 'running')];
      });
      // 轮到它时重新查过会话
      expect(ctx.log.events.slice(mark).some((e) => e.vmId === queued.vmId && e.method === 'session.list')).toBe(true);
      expect(ctx.log.upgrades(queued.vmId)).toEqual([]);
      expect((await getVm(ctx.s, queued.vmId)).upgrade).toBeNull();

      queued.sessions = [session('s-run', 'idle')];
      await nextPoll(ctx, [queued]);
      await waitUpgrade(ctx, queued.vmId, 'agent.upgrade.begin');
    },
    CASE_MS,
  );
});
