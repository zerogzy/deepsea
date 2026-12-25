// 单元测试：端到端用的测试网关（vm-gateway.ts，design.md 决策 10）。
// 用真的中转端（agent/src/agent.ts，测试 shell）连它：能上线、能经使用端回 exec、断开后记下线。
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { startAgent } from '../../../agent/src/agent.ts';
import type { Agent } from '../../../agent/src/agent.ts';
import { testShell } from '../../../packages/test-kit/src/index.ts';
import { newAgentToken, parseIpv4Lines, startVmGateway, TEST_AGENT_TOKEN_PATTERN } from './vm-gateway.ts';
import type { VmGateway } from './vm-gateway.ts';

const opened: { gw?: VmGateway; agents: Agent[] } = { agents: [] };
afterEach(async () => {
  for (const a of opened.agents.splice(0)) await a.close();
  await opened.gw?.close();
  opened.gw = undefined;
});

describe('token 和证书', () => {
  test('接入 token 是 deepsea_at_ 格式，每次不同', () => {
    const a = newAgentToken();
    expect(a).toMatch(TEST_AGENT_TOKEN_PATTERN);
    expect(newAgentToken()).not.toBe(a);
  });

  test('网关的服务器证书 SAN 有 deepsea-manager 和 localhost，由给出的 CA 签', async () => {
    const gw = await startVmGateway({ vms: ['deepsea-test-unit-a'], host: '127.0.0.1' });
    opened.gw = gw;
    const cert = new X509Certificate(readFileSync(path.join(gw.dir, 'server.crt')));
    expect(cert.subjectAltName).toContain('DNS:deepsea-manager');
    expect(cert.subjectAltName).toContain('DNS:localhost');
    expect(cert.verify(new X509Certificate(gw.caPem).publicKey)).toBe(true);
    expect(gw.managerUrl).toBe(`wss://deepsea-manager:${gw.port}/agent`);
    expect(gw.agentToken('deepsea-test-unit-a')).toMatch(TEST_AGENT_TOKEN_PATTERN);
    expect(() => gw.agentToken('other')).toThrow(/unknown vm/);
  });
});

describe('连真的中转端', () => {
  test('上线、exec、下线', async () => {
    const vm = 'deepsea-test-unit-b';
    const gw = await startVmGateway({ vms: [vm, 'deepsea-test-unit-c'], host: '127.0.0.1' });
    opened.gw = gw;
    const sh = testShell();
    const t0 = Date.now();
    const agent = startAgent({
      managerUrl: `wss://localhost:${gw.port}/agent`,
      ca: gw.caPem,
      token: gw.agentToken(vm),
      shell: sh.path,
      shellArgs: sh.args,
      backoff: { initialMs: 50, maxMs: 200, jitter: 0 },
    });
    opened.agents.push(agent);
    const at = await gw.waitOnline(vm, 10_000, t0);
    expect(at).toBeGreaterThanOrEqual(t0);
    expect(gw.isOnline(vm)).toBe(true);
    expect(gw.isOnline('deepsea-test-unit-c')).toBe(false);

    const r = await gw.exec(vm, 'echo deepsea-$((1+2))', { timeoutMs: 10_000 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe('deepsea-3');
    const r2 = await gw.exec(vm, 'cat', { stdin: 'from-stdin' });
    expect(r2.stdout).toBe('from-stdin');
    // timeoutMs 是总期限：命令比它长时由中转端按剩下的时间结束，整次调用不超过总期限
    const t2 = Date.now();
    const r3 = await gw.exec(vm, 'sleep 30', { timeoutMs: 5_000 });
    expect(r3.timedOut).toBe(true);
    expect(Date.now() - t2).toBeLessThan(5_000);

    const t1 = Date.now();
    await agent.close();
    opened.agents.length = 0;
    await gw.waitOffline(vm, 10_000, t1);
    expect(gw.isOnline(vm)).toBe(false);
    // 日志里没有 token
    expect(gw.logLines.join('\n')).not.toContain(gw.agentToken(vm));
  }, 30_000);

  test('waitOnline 超时：信息里有 VM 名', async () => {
    const gw = await startVmGateway({ vms: ['deepsea-test-unit-d'], host: '127.0.0.1' });
    opened.gw = gw;
    await expect(gw.waitOnline('deepsea-test-unit-d', 100)).rejects.toThrow(/deepsea-test-unit-d/);
  });
});

describe('parseIpv4Lines', () => {
  test('只挑合法的点分十进制地址', () => {
    expect(parseIpv4Lines('172.27.80.1\r\n\r\nfe80::1\r\n999.1.1.1\r\n10.0.0.01\r\n 192.168.0.5 \r\n')).toEqual(['172.27.80.1', '192.168.0.5']);
  });
});
