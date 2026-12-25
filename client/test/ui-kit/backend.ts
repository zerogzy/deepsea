// startUiBackend（p1c design.md 决策 14；p2-manager tasks.md 18.4 改用测试管理端）：界面测试的后端——测试管理端加进程内中转端，
// claude 用回放。
//
//   const be = await startUiBackend({ claude: createReplaySpawnSequence([loadRecording('single')]) });
//   const app = await launchDeepSea();
//   // 在登录页填 be.url、be.username、be.password，CA 选 be.caPath
//   be.appLink.blackhole(); be.appLink.restore();   // 断开、恢复应用到管理端使用端入口的连接
//   be.agentLink.blackhole(); be.agentLink.dropAll(); // 断开中转端到管理端的连接（中转端和它的会话都不停）
//   await be.agentOffline(); await be.agentOnline(); // 让中转端下线、再上线
//   be.manager.rpcs                                   // 管理端转发给中转端的 RPC（vmId、方法和参数）
//   const other = await be.connectOtherClient();      // 第二个使用端（client-core），模拟"另一个使用端回答"
//   be.useClaude(createReplaySpawnSequence([...]));   // 换回放：之后启动的 claude 用新的（同一套后端跑多个用例时）
//   createClient({ url: be.url, ca: be.ca, token: be.ticketFn() })  // 用 client-core 以这个子账号连接（每次连接换新票据）
//   await be.close();
//
// - 管理端：startTestManager（RPC 记录器打开）；建一个子账号（be.username / be.password，假凭据），
//   建 VM vm-a、markReady、分配给它，中转端用 startTestAgent(manager.agentTarget(接入凭据)) 连进来；
//   withVm: false 时子账号没有 VM、也不起中转端（"没有分配 VM"的场景），之后可以用 assignReadyVm 分一台；
// - 中转端的 homeDir 和 exec 都在沙箱里（prepareSandbox）：假的 claude、python3，HOME、USERPROFILE、CLAUDE_CONFIG_DIR 指向沙箱；
// - 应用经一个 TCP 代理（appLink）连管理端的使用端入口（握手和 /client/api/* 都走它）；第二个使用端、ticketFn 直连管理端，
//   不受 appLink 影响；中转端经另一个 TCP 代理（agentLink，即 startTestAgent 的 via）连中转端入口；
// - 子账号的密码、管理端的 CA、接入凭据都是测试现生成或写死的假凭据。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { accountApi, AccountApiError, createClient, TokenError } from '../../../packages/client-core/src/index.ts';
import type { DeepSeaClient } from '../../../packages/client-core/src/index.ts';
import { createReplaySpawn, makeTempDir, startTcpProxy, startTestAgent, startTestManager } from '../../../packages/test-kit/src/index.ts';
import type { ReplaySpawnSequence, TcpProxy, TestAgent, TestAgentOptions, TestManager } from '../../../packages/test-kit/src/index.ts';
import type { Clock } from '../../../manager/src/clock.ts';
import { claudeCalls, prepareSandbox } from './sandbox.ts';
import type { FakeClaudeCall, UiSandbox } from './sandbox.ts';

export interface UiBackendOptions extends Omit<TestAgentOptions, 'agentId' | 'via' | 'sandbox' | 'homeDir'> {
  /** 子账号的用户名，默认 DEFAULT_USERNAME。 */
  username?: string;
  /** 子账号的密码（至少 8 位，假凭据），默认 DEFAULT_PASSWORD。 */
  password?: string;
  /** 是否给子账号分一台就绪的 vm-a 并起中转端，默认 true。false 时用于"没有分配 VM"的场景。 */
  withVm?: boolean;
  /** 管理端的时钟（startTestManager 的 clock），默认真实时钟。"被锁定"的场景传假时钟，让 retryAfterSec 是确定的值。 */
  managerClock?: Clock;
}

export const DEFAULT_USERNAME = 'deepsea-test-alice';
export const DEFAULT_PASSWORD = 'deepsea-test-pass-1';
/** 默认分给子账号的 VM 的显示名（窗口标题 "DeepSea - vm-a"）。 */
export const DEFAULT_VM_NAME = 'vm-a';

/** assignReadyVm 的结果。 */
export interface ReadyVm {
  vmId: string;
  /** 假的建 VM 接口截下的接入凭据。 */
  agentToken: string;
  /** 以这个接入凭据连进来的进程内中转端（claude 回放、沙箱同 startUiBackend）。 */
  agent: TestAgent;
}

export interface UiBackend {
  readonly manager: TestManager;
  /** 当前的中转端（agentOnline 之后是新的一个）；子账号没有 VM 或中转端下线时抛错。 */
  readonly agent: TestAgent;
  readonly sandbox: UiSandbox;
  /** 子账号的 ID。 */
  readonly subAccountId: number;
  /** 分给子账号的 VM 的 ID（RPC 记录里的 agentId）；没有 VM 时为 null。 */
  readonly vmId: string | null;
  /** 应用用的使用端地址（经 appLink），wss://localhost:<端口>/client。 */
  readonly url: string;
  /** 子账号的用户名和密码（假凭据）。 */
  readonly username: string;
  readonly password: string;
  /** 管理端 CA 的 PEM，以及写好的文件路径（登录页选它）。 */
  readonly ca: string;
  readonly caPath: string;
  /** 应用到管理端使用端入口之间的 TCP 代理。 */
  readonly appLink: TcpProxy;
  /** 中转端到管理端中转端入口之间的 TCP 代理（所有中转端共用）：断开它模拟中转端掉线，中转端本身和会话不停。 */
  readonly agentLink: TcpProxy;
  /**
   * 给 client-core 的取票据函数（ClientOptions.token）：第一次调用时用子账号登录拿记住登录的凭据，之后每次调用换一张新票据。
   * 直连管理端，不经 appLink。401 → TokenError('auth')；vm 为 null → TokenError('no_vm')；连不上 → TokenError('network')。
   * 每次调用 ticketFn() 得到一个各自登录的新函数。
   */
  ticketFn(): () => Promise<string>;
  /**
   * 给子账号（默认本后端的子账号）分配一台就绪的 VM：经后台建 VM、markReady、分配（不是 200 时抛错），起进程内中转端连进来。
   * 分给本后端的子账号时，它成为 be.agent、be.vmId（agentOffline、agentOnline 对它生效）。
   */
  assignReadyVm(options?: { name?: string; subAccountId?: number }): Promise<ReadyVm>;
  /** 假 claude 的调用记录。 */
  claudeCalls(): FakeClaudeCall[];
  /** 让中转端下线（关闭它）。 */
  agentOffline(): Promise<void>;
  /** 用同样的选项、同一个接入凭据再启动一个中转端。 */
  agentOnline(): Promise<void>;
  /**
   * 换 claude 的回放（p1c design.md 决策 14「界面层的提速」）：之后启动的 claude 用 claude，已经在跑的不受影响。
   * 取值和 startUiBackend 的 claude 一样；一组脚本时从换的这一刻起重新按启动次数计。
   */
  useClaude(claude: TestAgentOptions['claude']): void;
  /** 用 client-core 以同一个子账号直连管理端，等到连上。close() 时一并关闭。 */
  connectOtherClient(): Promise<DeepSeaClient>;
  close(): Promise<void>;
}

export async function startUiBackend(options: UiBackendOptions): Promise<UiBackend> {
  const { username = DEFAULT_USERNAME, password = DEFAULT_PASSWORD, withVm = true, managerClock, ...agentRest } = options;
  const manager = await startTestManager({ recordRpcs: true, ...(managerClock !== undefined ? { clock: managerClock } : {}) });
  const agents: TestAgent[] = [];
  let appLink: TcpProxy | undefined;
  let agentLinkOpened: TcpProxy | undefined;
  const others: DeepSeaClient[] = [];
  try {
    const subAccountId = await manager.createSubAccount(username, password);
    const sandbox = prepareSandbox(makeTempDir('uisandbox'));
    const caPath = path.join(manager.dir, 'deepsea-test-ca.pem');
    writeFileSync(caPath, manager.ca);
    const link = await startTcpProxy(manager.app.clientEntry.port);
    appLink = link;
    const agentLink = await startTcpProxy(manager.app.agentEntry.port);
    agentLinkOpened = agentLink;
    // 中转端拿到的是一个转发用的启动序列，背后的回放可以随时换（useClaude）
    let current: TestAgentOptions['claude'] = options.claude;
    let started = 0; // 换上 current 之后启动了几次（一组脚本时按它选第几份）
    const forward: ReplaySpawnSequence = {
      spawn: (spawnOptions) => {
        const c = current;
        if ('spawn' in c) return c.spawn(spawnOptions);
        const scripts = Array.isArray(c) ? c : [c];
        const script = scripts[Math.min(started++, scripts.length - 1)]!;
        return createReplaySpawn(script, { timeScale: options.timeScale ?? 0 })(spawnOptions);
      },
      get spawns() {
        return 'spawn' in current ? current.spawns : [];
      },
      get errors() {
        return 'spawn' in current ? current.errors : [];
      },
    };
    const agentOptions: TestAgentOptions = { ...agentRest, claude: forward, sandbox: sandbox.home, via: agentLink };
    const startAgentFor = async (agentToken: string): Promise<TestAgent> => {
      const a = await startTestAgent(manager.agentTarget(agentToken), agentOptions);
      agents.push(a);
      return a;
    };
    const ep = { base: manager.clientApiBase, ca: manager.ca };

    /** 本后端子账号的 VM 和中转端（没有 VM 时 vm 为 undefined）。 */
    let vm: { vmId: string; agentToken: string } | undefined;
    let agent: TestAgent | undefined;

    const assignReadyVm = async (o: { name?: string; subAccountId?: number } = {}): Promise<ReadyVm> => {
      const target = o.subAccountId ?? subAccountId;
      const { vmId, agentToken } = await manager.createVm(o.name ?? DEFAULT_VM_NAME);
      manager.markReady(vmId);
      const r = await manager.assign(vmId, target);
      if (r.status !== 200) throw new Error(`assign failed: ${r.status} ${String(r.body?.error)}`);
      const online = manager.waitForLog('agent_online', (e) => e.agentId === vmId);
      // 一起等：启动失败时 waitForLog 之后的超时也有人接
      const [a] = await Promise.all([startAgentFor(agentToken), online]);
      if (target === subAccountId) {
        vm = { vmId, agentToken };
        agent = a;
      }
      return { vmId, agentToken, agent: a };
    };
    if (withVm) await assignReadyVm();

    const ticketFn = (): (() => Promise<string>) => {
      let refresh: string | undefined;
      return async () => {
        try {
          if (refresh === undefined) {
            const r = await accountApi.login(ep, { username, password });
            if (!r.ok) throw new TokenError(r.status === 401 || r.status === 403 ? 'auth' : 'network', `login failed: ${r.status} ${r.error}`);
            refresh = r.refreshToken;
          }
          const t = await accountApi.ticket(ep, refresh);
          if (!t.ok) throw new TokenError(t.status === 401 ? 'auth' : 'network', `ticket failed: ${t.status} ${t.error}`);
          if (t.vm === null) throw new TokenError('no_vm', 'no vm assigned');
          return t.ticket;
        } catch (err) {
          if (err instanceof AccountApiError) throw new TokenError('network', err.message);
          throw err;
        }
      };
    };

    const backend: UiBackend = {
      manager,
      get agent(): TestAgent {
        if (vm === undefined) throw new Error('no vm assigned');
        if (agent === undefined) throw new Error('agent is offline');
        return agent;
      },
      sandbox,
      subAccountId,
      get vmId() {
        return vm?.vmId ?? null;
      },
      url: `wss://localhost:${link.port}/client`,
      username,
      password,
      ca: manager.ca,
      caPath,
      appLink: link,
      agentLink,
      ticketFn,
      assignReadyVm,
      claudeCalls: () => claudeCalls(sandbox),
      async agentOffline() {
        const a = agent;
        agent = undefined;
        await a?.close();
      },
      async agentOnline() {
        if (vm === undefined) throw new Error('no vm assigned');
        if (agent !== undefined) throw new Error('agent is already online');
        const vmId = vm.vmId;
        // 等管理端登记这一次上线：agent_online 的条数比启动前多
        const onlineCount = (): number => manager.logs().filter((x) => x.event === 'agent_online' && x.agentId === vmId).length;
        const before = onlineCount();
        const online = manager.waitForLog('agent_online', (e) => e.agentId === vmId && onlineCount() > before);
        // 一起等：启动失败时 waitForLog 之后的超时也有人接
        [agent] = await Promise.all([startAgentFor(vm.agentToken), online]);
      },
      useClaude(claude) {
        if (!('spawn' in claude) && Array.isArray(claude) && claude.length === 0) throw new Error('at least one script is required');
        current = claude;
        started = 0;
      },
      async connectOtherClient() {
        const client = createClient({ url: manager.clientUrl, ca: manager.ca, token: ticketFn(), backoff: { initialMs: 50, maxMs: 200, jitter: 0 } });
        others.push(client);
        await client.waitConnected(5000);
        return client;
      },
      async close() {
        await Promise.all(others.map((c) => c.close()));
        await Promise.all(agents.map((a) => a.close()));
        agent = undefined;
        await link.close();
        await agentLink.close();
        await manager.stop();
      },
    };
    return backend;
  } catch (err) {
    await Promise.all(others.map((c) => c.close()));
    await Promise.all(agents.map((a) => a.close()));
    await appLink?.close();
    await agentLinkOpened?.close();
    await manager.stop();
    throw err;
  }
}
