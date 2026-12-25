// 场景测试：host-infra / 防火墙只检查不修改（没有放行、已经放行）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「防火墙只检查不修改」；design.md 决策 3（infra/firewall-check.ts
//       只读地查有没有放行中转端口的入站规则，结果放进 GET /admin/api/infra 的 firewall；没有放行时带管理员要运行的命令；
//       管理端不改防火墙）。
//
// 集成层：startInfraEnv 走真实的启动准备，防火墙的查询结果由测试注入（hyperv.firewallCheck）。
// "没有执行任何修改防火墙的命令"：管理端对 Hyper-V / PowerShell 的操作都经假 Hyper-V 的 runner，断言 hv.calls 里没有名字含
// firewall 的操作；查询只走注入的函数，它收到的端口是中转端入口的端口。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { FirewallState } from '../../../src/infra/firewall-check.ts';
import { ADDRESS_CHECK_MS } from '../../../src/infra/prepare.ts';
import {
  INFRA_TEST_TIMEOUT_MS,
  INFRA_WAIT_MS,
  NO_RETRY_OBSERVE_MS,
  privateInterfaces,
  sleep,
  startInfraEnv,
  waitFirewall,
  waitNetworkReady,
} from './helpers.ts';
import type { InfraEnv } from './helpers.ts';

let env: InfraEnv | undefined;
afterEach(async () => {
  await env?.stop();
  env = undefined;
});

describe('host-infra / 防火墙只检查不修改', () => {
  test(
    'host-infra / 防火墙只检查不修改 / 没有放行',
    async () => {
      const ports: number[] = [];
      env = await startInfraEnv({
        mode: 'succeed',
        firewallCheck: async (port) => {
          ports.push(port);
          return { state: 'blocked', command: `New-NetFirewallRule -DisplayName "deepsea-test" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port}` };
        },
      });
      const { m, s, hv } = env;
      const fw = (await waitFirewall(s, (st) => st.state !== 'unknown', '不是 unknown')) as FirewallState;
      expect(fw.state, `防火墙一项为没有放行：${JSON.stringify(fw)}`).toBe('blocked');
      const command = (fw as Extract<FirewallState, { state: 'blocked' }>).command;
      expect(typeof command === 'string' && command.length > 0, '带一条要运行的命令').toBe(true);
      expect(command, '命令里有中转端口').toContain(String(m.app.agentEntry.port));

      expect(ports.length, '查过防火墙').toBeGreaterThan(0);
      expect(new Set(ports), '查的是中转端入口的端口').toEqual(new Set([m.app.agentEntry.port]));
      // 等网络也装完，把启动准备整个走完再看有没有改防火墙的操作
      await waitNetworkReady(s);
      const fwOps = hv.calls.filter((c) => /firewall/i.test(c.op));
      expect(fwOps.map((c) => c.op), '管理端没有执行任何修改防火墙的命令').toEqual([]);
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    'host-infra / 防火墙只检查不修改 / 已经放行',
    async () => {
      const ports: number[] = [];
      env = await startInfraEnv({
        mode: 'succeed',
        firewallCheck: async (port) => {
          ports.push(port);
          return { state: 'allowed' };
        },
      });
      const { m, s } = env;
      const fw = await waitFirewall(s, (st) => st.state !== 'unknown', '不是 unknown');
      expect(fw, '防火墙一项为已放行').toEqual({ state: 'allowed' });
      expect(new Set(ports), '查的是中转端入口的端口').toEqual(new Set([m.app.agentEntry.port]));
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});

// 审查意见 F15：真的查询每次起一个 PowerShell（期限 2 分钟），比对每 60 秒一次：上一次还没查完时跳过这一轮；
// 关闭管理端时结束正在查的那个（查询函数收到的 AbortSignal 被触发）。
describe('防火墙检查的并发和关闭（审查意见 F15）', () => {
  test(
    '上一次还没查完时，这一轮比对不再查；查完之后照常查',
    async () => {
      const clock = createFakeClock();
      let reads = 0;
      let calls = 0;
      let hang: (() => void) | undefined;
      env = await startInfraEnv({
        mode: 'succeed',
        clock,
        networkInterfaces: () => {
          reads += 1;
          return privateInterfaces();
        },
        firewallCheck: async () => {
          calls += 1;
          // 第一次（装好网络之后）立即回答；之后的停住，直到测试放行
          if (calls === 1) return { state: 'allowed' };
          await new Promise<void>((r) => (hang = r));
          return { state: 'allowed' };
        },
      });
      const { s } = env;
      await waitNetworkReady(s);
      await waitFirewall(s, (st) => st.state === 'allowed', 'allowed');
      expect(calls, '前提：装好网络之后查了一次').toBe(1);

      /** 跑一次比对：时钟前进 ADDRESS_CHECK_MS，等管理端读了一次网卡（这次比对确实跑了）。 */
      const check = async (): Promise<void> => {
        const before = reads;
        await clock.advanceAsync(ADDRESS_CHECK_MS);
        const deadline = Date.now() + INFRA_WAIT_MS;
        while (reads === before) {
          if (Date.now() > deadline) throw new Error('时钟前进后管理端没有做比对');
          await sleep(20);
        }
      };
      await check();
      expect(calls, '第二次比对时查了一次（停住了）').toBe(2);
      await check();
      await check();
      expect(calls, '上一次还没查完：这两轮都不再查').toBe(2);

      hang!();
      await sleep(NO_RETRY_OBSERVE_MS);
      await check();
      expect(calls, '查完之后的下一轮照常查').toBe(3);
      hang!();
    },
    INFRA_TEST_TIMEOUT_MS,
  );

  test(
    '关闭管理端时结束正在查的那次（查询收到的 AbortSignal 被触发）',
    async () => {
      const signals: Array<AbortSignal | undefined> = [];
      let reached!: () => void;
      const reachedP = new Promise<void>((r) => (reached = r));
      env = await startInfraEnv({
        mode: 'succeed',
        firewallCheck: (_port, signal) => {
          signals.push(signal);
          reached();
          // 一直查不完，直到被结束
          return new Promise<FirewallState>((resolve) => {
            signal?.addEventListener('abort', () => resolve({ state: 'error', error: 'aborted' }), { once: true });
          });
        },
      });
      await waitNetworkReady(env.s);
      await reachedP;
      expect(signals[0], '查询收到了 AbortSignal').toBeInstanceOf(AbortSignal);
      expect(signals[0]!.aborted, '前提：还没关闭时没有结束').toBe(false);
      await env.stop();
      env = undefined;
      expect(signals[0]!.aborted, '关闭管理端时结束了正在查的那次').toBe(true);
    },
    INFRA_TEST_TIMEOUT_MS,
  );
});
