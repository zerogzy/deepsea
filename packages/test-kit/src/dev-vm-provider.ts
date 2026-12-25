// 端到端测试用的建 VM 接口（p2-manager design.md 决策 18「端到端」，tasks 19.1）：实现 manager/src/vm/provider.ts 的
// VmProvider，"建一台 VM"就是用 startVmAgent 在开发 VM 里起一个中转端，经反向隧道连到测试管理端的中转端入口。
// 只给 *.e2e.test.ts 用（会经 ssh 操作开发 VM）。
//
//   const provider = createDevVmProvider();
//   const tm = await startTestManager({ provider });
//   provider.bind(() => ({ port: tm.app.agentEntry.port, ca: tm.ca, waitForLog: tm.waitForLog }));
//   provider.nextCreate({ claudeConfig: 'isolated', signInLoginMs: 30_000 });   // 下一次 create 的做法，默认 isolated
//   const { vmId } = await tm.createVm('vm-a');                                // 管理端调 create，凭据由 provider 截下
//   const inst = await provider.waitCreated(vmId);                              // 等中转端上线
//   ...
//   await provider.releaseAll();                                                // 收尾：只结束中转端，不经管理端收回
//
// create：把接入凭据经 startVmAgent（ssh 的标准输入）交给 VM 里的辅助脚本，不出现在命令行和日志里；
//   - isolated（默认）：中转端的 claudeConfigDir 是辅助脚本临时目录（/tmp/deepsea-test-<运行编号>-e2eagent-*）里新建的空目录，
//     不碰开发 VM 原有的登录；
//   - vm-login：不设 claudeConfigDir，中转端用开发 VM 原有的登录（对话测试用）。
// destroy（管理端收回时调）：
//   - isolated：结束这个中转端（辅助脚本按 PID 发 SIGTERM，5 秒后按进程组 SIGKILL），确认 VM 里这个 PID 已经不在，
//     再删掉它的临时目录（连同 claude 配置目录）并确认删掉了；
//   - vm-login：拒绝（抛错）。管理端收回时先发 agent.logout 再调 destroy，所以这里拒绝挡不住退出登录，只是让误收回变成
//     明显的失败；不收回这台 VM 由测试自己保证（见 manager/test/e2e/p2.e2e.test.ts）。
// release：只结束中转端、删临时目录，不调管理端（不发 agent.logout），vm-login 的 VM 和测试收尾用它。
// restart 不支持（抛错）；ejectSeed 什么都不做；state 按中转端是否还在回 running / missing。
//
// 只结束自己启动的中转端（startVmAgent 报告的 PID），只删 /tmp/deepsea-test-<本次运行编号>-e2eagent-* 形状的目录。
import type { VmCreateSpec, VmPowerState, VmProvider } from '../../../manager/src/vm/provider.ts';
import type { TestGateway } from './gateway.ts';
import { getRunId } from './run.ts';
import { startVmAgent, vmExec } from './vm.ts';
import type { VmAgent, VmAgentOptions, VmExecResult } from './vm.ts';

export type DevVmClaudeConfig = 'isolated' | 'vm-login';

export interface DevVmCreateOptions {
  /** 默认 isolated（见文件头）。 */
  claudeConfig?: DevVmClaudeConfig;
  /** 中转端的授权期限（毫秒），省略时用中转端的默认值。 */
  signInLoginMs?: number;
  /** 中转端配置的空闲回收时长。 */
  reclaim?: { idleMs?: number; unattendedMs?: number };
}

/** 测试管理端的中转端入口：startVmAgent 的目标。 */
export interface DevVmTarget {
  port: number;
  ca: string;
  waitForLog: TestGateway['waitForLog'];
}

export interface DevVmInstance {
  readonly vmId: string;
  readonly claudeConfig: DevVmClaudeConfig;
  readonly agent: VmAgent;
  /** VM 里中转端的 PID。 */
  readonly pid: number;
  /** 辅助脚本的临时目录（/tmp/deepsea-test-<运行编号>-e2eagent-*）。 */
  readonly dir: string;
  /** isolated 时的 claude 配置目录（在 dir 里面）；vm-login 时为 null。 */
  readonly claudeConfigDir: string | null;
  /** 已经 destroy 或 release 过。 */
  readonly ended: boolean;
}

export type DevVmProviderMethod = 'create' | 'ejectSeed' | 'restart' | 'destroy' | 'state';

export interface DevVmProvider extends VmProvider {
  /** 每次调用：方法名和 vmId，按调用顺序（不含凭据）。 */
  readonly calls: Array<{ method: DevVmProviderMethod; vmId: string }>;
  /** 接上测试管理端的中转端入口（管理端起来之后、第一次 create 之前调）。 */
  bind(target: () => DevVmTarget): void;
  /** 下一次 create 的做法；不调时用默认值。可以连调几次，按顺序用掉。 */
  nextCreate(options: DevVmCreateOptions): void;
  /** create 时截下的接入凭据原文（testManager.createVm 靠它拿凭据）；没 create 过时为 undefined。 */
  agentToken(vmId: string): string | undefined;
  /** 已经起来的中转端；create 还没完成或失败时为 undefined。 */
  instance(vmId: string): DevVmInstance | undefined;
  /** 等这台 VM 的 create 完成（中转端上线）；create 失败时以那个错误失败，没调过 create 时立即失败。 */
  waitCreated(vmId: string): Promise<DevVmInstance>;
  /** 只结束中转端、删临时目录（见文件头），不经管理端，不发 agent.logout。可重复调用。 */
  release(vmId: string): Promise<void>;
  /** 对所有还没结束的中转端调 release；单个失败不影响其他的，最后抛出第一个错误。 */
  releaseAll(): Promise<void>;
}

/** 依赖（单元测试注入假的，默认是真的开发 VM）。 */
export interface DevVmProviderDeps {
  startAgent?: (target: Pick<TestGateway, 'port' | 'ca' | 'agentToken' | 'waitForLog'>, options: VmAgentOptions) => Promise<VmAgent>;
  exec?: (command: string, timeoutMs?: number) => Promise<VmExecResult>;
  runId?: string;
  /** 等中转端上线的期限，默认 120 秒。 */
  startTimeoutMs?: number;
}

/** 辅助脚本临时目录的形状：makeTempDir('e2e-agent') 在 VM 的 /tmp 下建的，只含 [a-z0-9/-] 和 mkdtemp 的随机后缀。 */
export function isOwnAgentDir(dir: string, runId: string): boolean {
  return new RegExp(`^/tmp/deepsea-test-${runId}-e2eagent-[A-Za-z0-9]{6}$`).test(dir);
}

const START_TIMEOUT_MS = 120_000;

interface Entry {
  claudeConfig: DevVmClaudeConfig;
  created: Promise<DevVmInstance>;
  inst: (DevVmInstance & { ended: boolean }) | undefined;
  ending: Promise<void> | undefined;
}

export function createDevVmProvider(deps: DevVmProviderDeps = {}): DevVmProvider {
  const startAgent = deps.startAgent ?? startVmAgent;
  const exec = deps.exec ?? vmExec;
  const runId = deps.runId ?? getRunId();
  const startTimeoutMs = deps.startTimeoutMs ?? START_TIMEOUT_MS;
  const calls: Array<{ method: DevVmProviderMethod; vmId: string }> = [];
  const tokens = new Map<string, string>();
  const entries = new Map<string, Entry>();
  const queue: DevVmCreateOptions[] = [];
  let target: (() => DevVmTarget) | undefined;

  /** 结束中转端，确认 PID 不在了，删临时目录并确认删掉了。force 时 PID 还在就按进程组 SIGKILL（收尾用）。 */
  const end = async (e: Entry, force: boolean): Promise<void> => {
    const inst = e.inst!;
    e.ending ??= (async () => {
      await inst.agent.stop();
      inst.ended = true;
      if (!Number.isSafeInteger(inst.pid) || inst.pid <= 1) throw new Error(`bad agent pid ${inst.pid}`);
      let alive = (await exec(`kill -0 ${inst.pid} 2>/dev/null`)).code === 0;
      if (alive && force) {
        await exec(`kill -KILL -- -${inst.pid} 2>/dev/null; kill -KILL ${inst.pid} 2>/dev/null; true`);
        alive = (await exec(`kill -0 ${inst.pid} 2>/dev/null`)).code === 0;
      }
      if (alive) throw new Error(`agent pid ${inst.pid} is still running on the dev VM after stop`);
      if (!isOwnAgentDir(inst.dir, runId)) throw new Error('refusing to remove a directory that is not this run\'s e2eagent directory');
      const rm = await exec(`rm -rf -- '${inst.dir}' && test ! -e '${inst.dir}'`);
      if (rm.code !== 0) throw new Error(`could not remove the agent directory on the dev VM: ${rm.stderr.slice(0, 200)}`);
    })();
    return e.ending;
  };

  const provider: DevVmProvider = {
    calls,
    bind(t) {
      target = t;
    },
    nextCreate(options) {
      queue.push({ ...options });
    },
    agentToken: (vmId) => tokens.get(vmId),
    instance: (vmId) => entries.get(vmId)?.inst,
    waitCreated(vmId) {
      const e = entries.get(vmId);
      return e === undefined ? Promise.reject(new Error(`dev VM provider: no create for ${vmId}`)) : e.created;
    },
    async release(vmId) {
      const e = entries.get(vmId);
      if (e === undefined) return;
      // create 还在进行时等它结束（失败了就没有要结束的）
      await e.created.catch(() => {});
      if (e.inst === undefined) return;
      await end(e, true);
    },
    async releaseAll() {
      let first: unknown;
      for (const vmId of [...entries.keys()]) {
        try {
          await provider.release(vmId);
        } catch (err) {
          first ??= err;
        }
      }
      if (first !== undefined) throw first;
    },

    create(spec: VmCreateSpec) {
      // 在第一个 await 之前截下凭据：管理端在 201 返回前就调了 create，testManager.createVm 紧接着来取
      tokens.set(spec.vmId, spec.agentToken);
      calls.push({ method: 'create', vmId: spec.vmId });
      const options = queue.shift() ?? {};
      const claudeConfig = options.claudeConfig ?? 'isolated';
      const entry: Entry = { claudeConfig, created: undefined as unknown as Promise<DevVmInstance>, inst: undefined, ending: undefined };
      entries.set(spec.vmId, entry);
      entry.created = (async () => {
        if (target === undefined) throw new Error('dev VM provider: bind() was not called');
        const t = target();
        const agent = await startAgent(
          { port: t.port, ca: t.ca, agentToken: () => spec.agentToken, waitForLog: t.waitForLog },
          {
            agentId: spec.vmId,
            timeoutMs: startTimeoutMs,
            isolatedClaudeConfig: claudeConfig === 'isolated',
            ...(options.signInLoginMs === undefined ? {} : { signInLoginMs: options.signInLoginMs }),
            ...(options.reclaim === undefined ? {} : { reclaim: options.reclaim }),
          },
        );
        const inst = { vmId: spec.vmId, claudeConfig, agent, pid: agent.pid, dir: agent.dir, claudeConfigDir: agent.claudeConfigDir, ended: false };
        entry.inst = inst;
        // 起来的中转端不合要求：先结束它再报错（不留进程）
        const bad =
          !isOwnAgentDir(agent.dir, runId)
            ? 'the agent directory is not this run\'s e2eagent directory'
            : claudeConfig === 'isolated' && agent.claudeConfigDir !== `${agent.dir}/claude-config`
              ? 'the isolated claude config directory is not inside the agent directory'
              : claudeConfig === 'vm-login' && agent.claudeConfigDir !== null
                ? 'a vm-login agent was started with its own claude config directory'
                : undefined;
        if (bad !== undefined) {
          await end(entry, true).catch(() => {});
          throw new Error(`dev VM provider: ${bad}`);
        }
        return inst;
      })();
      // 测试不一定 await waitCreated：不让失败成为未处理的拒绝
      entry.created.catch(() => {});
      return entry.created.then(() => ({ providerData: { devVm: spec.vmId } }));
    },
    async ejectSeed(vmId) {
      calls.push({ method: 'ejectSeed', vmId });
    },
    async restart(vmId) {
      calls.push({ method: 'restart', vmId });
      throw new Error('dev VM provider: restart is not supported');
    },
    async destroy(vmId) {
      calls.push({ method: 'destroy', vmId });
      const e = entries.get(vmId);
      if (e === undefined) return; // 接口幂等：没建过的当作已经不在
      if (e.claudeConfig === 'vm-login') throw new Error('dev VM provider: refusing to destroy a VM that uses the dev VM login');
      await e.created.catch(() => {});
      if (e.inst === undefined) return;
      await end(e, false);
    },
    async state(vmId) {
      calls.push({ method: 'state', vmId });
      const inst = entries.get(vmId)?.inst;
      const s: VmPowerState = inst !== undefined && !inst.ended && !inst.agent.exited ? 'running' : 'missing';
      return s;
    },
  };
  return provider;
}
