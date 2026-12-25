// 端到端脚手架自检（tasks 10.2）：同步到开发 VM，在 VM 里启动真实中转端，经反向隧道连上宿主机的测试网关，
// 跑一条 exec，再停掉中转端。不开会话、不发消息，不消耗 claude 额度；归在端到端一档，因为要连开发 VM。
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startTestGateway } from '../src/gateway.ts';
import { getRunId } from '../src/run.ts';
import type { TestGateway } from '../src/gateway.ts';
import { startVmAgent, syncToVm, vmExec } from '../src/vm.ts';
import type { VmAgent } from '../src/vm.ts';

describe('端到端脚手架', () => {
  let gw: TestGateway;
  let agent: VmAgent;

  beforeAll(async () => {
    await syncToVm();
    gw = await startTestGateway();
    agent = await startVmAgent(gw);
  }, 600_000);

  afterAll(async () => {
    await agent?.stop();
    await gw?.close();
  }, 60_000);

  test('VM 里的中转端上线，exec 经网关在 VM 里执行', async () => {
    const client = await gw.connectClient('client-agent-a');
    client.send({ ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'uname -s' } });
    const res = await client.next((f) => f.ch === 'rpc' && f.id === 'r1', 30_000);
    expect(res).toMatchObject({ result: { exitCode: 0, timedOut: false } });
    expect((res as { result: { stdout: string } }).result.stdout).toMatch(/^Linux\n/);
  }, 60_000);

  // 10.4 安全审查 S4：中转端运行期间另一次同步不能改写它正在用的代码
  test('中转端运行期间 syncToVm 拿不到锁，报错而不改写目录', async () => {
    await expect(syncToVm()).rejects.toThrow(/正被另一次端到端测试使用/);
    const alive = await vmExec(`kill -0 ${agent.pid} && echo alive`);
    expect(alive.stdout.trim()).toBe('alive');
  }, 120_000);

  test('vmExec 能看到中转端进程和本次的凭据目录；stop 后进程退出、目录删除、网关记下下线', async () => {
    const dirs = `ls -d /tmp/deepsea-test-${getRunId()}-e2eagent-* 2>/dev/null | wc -l`;
    const before = await vmExec(`kill -0 ${agent.pid} && echo alive; ${dirs}`);
    expect(before.code).toBe(0);
    expect(before.stdout).toBe('alive\n1\n');
    expect(agent.exited).toBe(false);
    await agent.stop();
    expect(agent.exited).toBe(true);
    const after = await vmExec(`kill -0 ${agent.pid} 2>/dev/null && echo alive || echo gone; ${dirs}`);
    expect(after.stdout).toBe('gone\n0\n');
    await gw.waitForLog('agent_offline', (e) => e['agentId'] === 'agent-a', 15_000);
  }, 60_000);
});
