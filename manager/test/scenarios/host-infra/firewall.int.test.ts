// 场景测试：host-infra / 防火墙只检查不修改（没有放行、已经放行）
// 依据：openspec/changes/p3b-vm-access/specs/host-infra/spec.md「防火墙只检查不修改」；design.md 决策 3（infra/firewall-check.ts
//       只读地查有没有放行中转端口的入站规则，结果放进 GET /admin/api/infra 的 firewall；没有放行时带管理员要运行的命令；
//       管理端不改防火墙）。
//
// 集成层：startInfraEnv 走真实的启动准备，防火墙的查询结果由测试注入（hyperv.firewallCheck）。
// "没有执行任何修改防火墙的命令"：管理端对 Hyper-V / PowerShell 的操作都经假 Hyper-V 的 runner，断言 hv.calls 里没有名字含
// firewall 的操作；查询只走注入的函数，它收到的端口是中转端入口的端口。
import { afterEach, describe, expect, test } from 'vitest';
import type { FirewallState } from '../../../src/infra/firewall-check.ts';
import { INFRA_TEST_TIMEOUT_MS, startInfraEnv, waitFirewall, waitNetworkReady } from './helpers.ts';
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
          return { state: 'blocked', command: `New-NetFirewallRule -DisplayName "moor-test" -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port}` };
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
