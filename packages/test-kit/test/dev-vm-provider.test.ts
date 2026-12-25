// 端到端用的建 VM 接口（p2-manager 任务 19.1）里不依赖开发 VM 的部分：startVmAgent 和 vmExec 换成假的。
import { describe, expect, test } from 'vitest';
import { createDevVmProvider, isOwnAgentDir } from '../src/dev-vm-provider.ts';
import type { DevVmProviderDeps } from '../src/dev-vm-provider.ts';
import type { VmAgent, VmAgentOptions, VmExecResult } from '../src/vm.ts';

const RUN = 'r1abc9';
const DIR = `/tmp/deepsea-test-${RUN}-e2eagent-Ab12Cd`;
const TOKEN = 'deepsea_at_fake-dev-vm-provider-token';
const spec = (vmId: string) => ({ vmId, cpuCount: 2, memoryMiB: 4096, diskGiB: 64, agentToken: TOKEN });
const waitForLog = async (): Promise<Record<string, unknown>> => ({});

interface Fake {
  deps: DevVmProviderDeps;
  starts: Array<{ target: { port: number; ca: string; token: string }; options: VmAgentOptions }>;
  execs: string[];
  stops: number;
  /** kill -0 的结果：true 表示进程还在。 */
  alive: boolean;
}

function fake(agentOverrides: Partial<VmAgent> = {}): Fake {
  const f: Fake = { deps: {}, starts: [], execs: [], stops: 0, alive: false };
  f.deps = {
    runId: RUN,
    async startAgent(target, options) {
      f.starts.push({ target: { port: target.port, ca: target.ca, token: target.agentToken(options.agentId ?? '') }, options });
      const isolated = options.isolatedClaudeConfig === true;
      return {
        pid: 4242,
        tunnelPort: 40000,
        logLines: [],
        exited: false,
        exit: undefined,
        dir: DIR,
        claudeConfigDir: isolated ? `${DIR}/claude-config` : null,
        async stop() {
          f.stops++;
        },
        ...agentOverrides,
      } as VmAgent;
    },
    async exec(command): Promise<VmExecResult> {
      f.execs.push(command);
      if (command.startsWith('kill -0')) return { code: f.alive ? 0 : 1, stdout: '', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return f;
}

const target = () => ({ port: 41234, ca: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n', waitForLog });

describe('createDevVmProvider', () => {
  test('create 在第一个 await 之前截下凭据；默认 isolated，按 nextCreate 传授权期限；中转端以 vmId 为 agentId 连到绑定的入口', async () => {
    const f = fake();
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    p.nextCreate({ signInLoginMs: 30_000 });
    const created = p.create(spec('vm-000000000001'));
    expect(p.agentToken('vm-000000000001')).toBe(TOKEN);
    expect(await created).toEqual({ providerData: { devVm: 'vm-000000000001' } });
    const inst = await p.waitCreated('vm-000000000001');
    expect(inst).toMatchObject({ vmId: 'vm-000000000001', claudeConfig: 'isolated', pid: 4242, dir: DIR, claudeConfigDir: `${DIR}/claude-config`, ended: false });
    expect(f.starts).toHaveLength(1);
    expect(f.starts[0]!.target).toEqual({ port: 41234, ca: target().ca, token: TOKEN });
    expect(f.starts[0]!.options).toMatchObject({ agentId: 'vm-000000000001', isolatedClaudeConfig: true, signInLoginMs: 30_000 });
    expect(await p.state('vm-000000000001', null)).toBe('running');
  });

  test('isolated 的 destroy：结束中转端、确认 PID 不在、删掉它的临时目录；之后 state 为 missing', async () => {
    const f = fake();
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    await p.create(spec('vm-000000000002'));
    await p.destroy('vm-000000000002', null);
    expect(f.stops).toBe(1);
    expect(f.execs).toEqual(['kill -0 4242 2>/dev/null', `rm -rf -- '${DIR}' && test ! -e '${DIR}'`]);
    expect(p.instance('vm-000000000002')?.ended).toBe(true);
    expect(await p.state('vm-000000000002', null)).toBe('missing');
    expect(p.calls.map((c) => c.method)).toEqual(['create', 'destroy', 'state']);
  });

  test('isolated 的 destroy：stop 之后 PID 还在时失败，不删目录', async () => {
    const f = fake();
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    await p.create(spec('vm-000000000003'));
    f.alive = true;
    await expect(p.destroy('vm-000000000003', null)).rejects.toThrow('still running');
    expect(f.execs.some((c) => c.startsWith('rm '))).toBe(false);
  });

  test('vm-login：不要独立配置目录；destroy 拒绝且不结束中转端；release 结束它、删临时目录', async () => {
    const f = fake();
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    p.nextCreate({ claudeConfig: 'vm-login' });
    await p.create(spec('vm-000000000004'));
    expect(f.starts[0]!.options.isolatedClaudeConfig).toBe(false);
    expect((await p.waitCreated('vm-000000000004')).claudeConfigDir).toBeNull();
    await expect(p.destroy('vm-000000000004', null)).rejects.toThrow('refusing');
    expect(f.stops).toBe(0);
    expect(f.execs).toEqual([]);
    await p.release('vm-000000000004');
    await p.release('vm-000000000004');
    expect(f.stops).toBe(1);
    expect(f.execs).toEqual(['kill -0 4242 2>/dev/null', `rm -rf -- '${DIR}' && test ! -e '${DIR}'`]);
  });

  test('release：stop 之后 PID 还在时按进程组 SIGKILL 再确认', async () => {
    const f = fake();
    f.alive = true;
    const exec = f.deps.exec!;
    f.deps.exec = async (command) => {
      if (command.startsWith('kill -KILL')) f.alive = false;
      return exec(command);
    };
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    await p.create(spec('vm-000000000005'));
    await p.release('vm-000000000005');
    expect(f.execs).toEqual([
      'kill -0 4242 2>/dev/null',
      'kill -KILL -- -4242 2>/dev/null; kill -KILL 4242 2>/dev/null; true',
      'kill -0 4242 2>/dev/null',
      `rm -rf -- '${DIR}' && test ! -e '${DIR}'`,
    ]);
  });

  test('起来的中转端临时目录不是本次运行的 e2eagent 目录：create 失败，中转端被结束，不删那个目录', async () => {
    const f = fake({ dir: '/home/deepsea/.claude', claudeConfigDir: '/home/deepsea/.claude/claude-config' });
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    await expect(p.create(spec('vm-000000000007'))).rejects.toThrow('not this run');
    expect(f.stops).toBe(1);
    expect(f.execs.some((c) => c.startsWith('rm '))).toBe(false);
  });

  test('isolated 却没有报告配置目录：create 失败', async () => {
    const f = fake({ claudeConfigDir: null });
    const p = createDevVmProvider(f.deps);
    p.bind(target);
    await expect(p.create(spec('vm-000000000008'))).rejects.toThrow('isolated claude config');
  });

  test('没 bind 就 create：失败，waitCreated 以同样的错误失败；没 create 过的 waitCreated 立即失败', async () => {
    const p = createDevVmProvider(fake().deps);
    await expect(p.create(spec('vm-000000000009'))).rejects.toThrow('bind()');
    await expect(p.waitCreated('vm-000000000009')).rejects.toThrow('bind()');
    await expect(p.waitCreated('vm-00000000000a')).rejects.toThrow('no create');
  });

  test('restart 不支持；没建过的 destroy 当作成功', async () => {
    const p = createDevVmProvider(fake().deps);
    await expect(p.restart('vm-00000000000b', null)).rejects.toThrow('not supported');
    await expect(p.destroy('vm-00000000000b', null)).resolves.toBeUndefined();
  });
});

describe('isOwnAgentDir', () => {
  test.each([
    [DIR, true],
    [`/tmp/deepsea-test-${RUN}-e2eagent-zzzzzz`, true],
    [`/tmp/deepsea-test-other1-e2eagent-Ab12Cd`, false],
    [`/tmp/deepsea-test-${RUN}-e2eagent-Ab12Cd/claude-config`, false],
    [`/tmp/deepsea-test-${RUN}-e2eagent-Ab'12C`, false],
    [`/tmp/deepsea-test-${RUN}-e2eagent-*`, false],
    ['/home/deepsea/.claude', false],
    [`/tmp/deepsea-test-${RUN}-e2ep2-Ab12Cd`, false],
  ])('%s → %s', (dir, ok) => {
    expect(isOwnAgentDir(dir, RUN)).toBe(ok);
  });
});
