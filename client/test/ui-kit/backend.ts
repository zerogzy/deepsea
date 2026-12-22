// startUiBackend（p1c design.md 决策 14）：界面测试的后端——test-kit 网关加进程内中转端，claude 用回放。
//
//   const be = await startUiBackend({ claude: createReplaySpawnSequence([loadRecording('single')]) });
//   const app = await launchMoor();
//   // 在登录页填 be.url、be.token，CA 选 be.caPath
//   be.appLink.blackhole(); be.appLink.restore();   // 断开、恢复应用到网关的连接
//   await be.agentOffline(); await be.agentOnline(); // 让中转端下线、再上线
//   be.gateway.rpcs                                   // 中转端收到的 RPC（方法和参数）
//   const other = await be.connectOtherClient();      // 第二个使用端（client-core），模拟"另一个使用端回答"
//   be.useClaude(createReplaySpawnSequence([...]));   // 换回放：之后启动的 claude 用新的（同一套后端跑多个用例时）
//   await be.close();
//
// - 中转端的 homeDir 和 exec 都在沙箱里（prepareSandbox）：假的 claude、python3，HOME、USERPROFILE、CLAUDE_CONFIG_DIR 指向沙箱；
// - 应用经一个 TCP 代理（appLink）连网关；第二个使用端直连网关，不受 appLink 影响；
// - token、CA 都是 test-kit 现生成的假凭据。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { MoorClient } from '../../../packages/client-core/src/index.ts';
import { createReplaySpawn, makeTempDir, startTcpProxy, startTestAgent, startTestGateway } from '../../../packages/test-kit/src/index.ts';
import type { ReplaySpawnSequence, TcpProxy, TestAgent, TestAgentOptions, TestGateway } from '../../../packages/test-kit/src/index.ts';
import { claudeCalls, prepareSandbox } from './sandbox.ts';
import type { FakeClaudeCall, UiSandbox } from './sandbox.ts';

export interface UiBackendOptions extends Omit<TestAgentOptions, 'agentId' | 'via' | 'sandbox' | 'homeDir'> {}

export interface UiBackend {
  readonly gateway: TestGateway;
  /** 当前的中转端（agentOnline 之后是新的一个）。 */
  readonly agent: TestAgent;
  readonly sandbox: UiSandbox;
  /** 应用用的网关地址（经 appLink），wss://localhost:<端口>/client。 */
  readonly url: string;
  /** 应用用的使用端 token（假凭据）。 */
  readonly token: string;
  /** 测试 CA 的 PEM，以及写好的文件路径（登录页选它）。 */
  readonly ca: string;
  readonly caPath: string;
  /** 应用到网关之间的 TCP 代理。 */
  readonly appLink: TcpProxy;
  /** 假 claude 的调用记录。 */
  claudeCalls(): FakeClaudeCall[];
  /** 让中转端下线（关闭它）。 */
  agentOffline(): Promise<void>;
  /** 用同样的选项再启动一个中转端。 */
  agentOnline(): Promise<void>;
  /**
   * 换 claude 的回放（p1c design.md 决策 14「界面层的提速」）：之后启动的 claude 用 claude，已经在跑的不受影响。
   * 取值和 startUiBackend 的 claude 一样；一组脚本时从换的这一刻起重新按启动次数计。
   */
  useClaude(claude: TestAgentOptions['claude']): void;
  /** 用 client-core 以同一个使用端身份直连网关，等到连上。close() 时一并关闭。 */
  connectOtherClient(): Promise<MoorClient>;
  close(): Promise<void>;
}

const AGENT_ID = 'agent-a';
const CLIENT_NAME = 'client-agent-a';

export async function startUiBackend(options: UiBackendOptions): Promise<UiBackend> {
  const gateway = await startTestGateway({ agents: [AGENT_ID], recordRpcs: true });
  const sandbox = prepareSandbox(makeTempDir('uisandbox'));
  const caPath = path.join(gateway.dir, 'moor-test-ca.pem');
  writeFileSync(caPath, gateway.ca);
  const appLink = await startTcpProxy(gateway.port);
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
  const agentOptions: TestAgentOptions = { ...options, claude: forward, agentId: AGENT_ID, sandbox: sandbox.home };
  let agent: TestAgent | undefined = await startTestAgent(gateway, agentOptions);
  const others: MoorClient[] = [];

  const backend: UiBackend = {
    gateway,
    get agent(): TestAgent {
      if (agent === undefined) throw new Error('agent is offline');
      return agent;
    },
    sandbox,
    url: `wss://localhost:${appLink.port}/client`,
    token: gateway.clientToken(CLIENT_NAME),
    ca: gateway.ca,
    caPath,
    appLink,
    claudeCalls: () => claudeCalls(sandbox),
    async agentOffline() {
      const a = agent;
      agent = undefined;
      await a?.close();
    },
    async agentOnline() {
      if (agent !== undefined) throw new Error('agent is already online');
      agent = await startTestAgent(gateway, agentOptions);
    },
    useClaude(claude) {
      if (!('spawn' in claude) && Array.isArray(claude) && claude.length === 0) throw new Error('at least one script is required');
      current = claude;
      started = 0;
    },
    async connectOtherClient() {
      const client = createClient({ url: `${gateway.url}/client`, ca: gateway.ca, token: gateway.clientToken(CLIENT_NAME), backoff: { initialMs: 50, maxMs: 200, jitter: 0 } });
      others.push(client);
      await client.waitConnected(5000);
      return client;
    },
    async close() {
      await Promise.all(others.map((c) => c.close()));
      await agent?.close();
      agent = undefined;
      await appLink.close();
      await gateway.close();
    },
  };
  return backend;
}
