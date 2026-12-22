// startUiBackend（p1c design.md 决策 14）：界面测试的后端——test-kit 网关加进程内中转端，claude 用回放。
//
//   const be = await startUiBackend({ claude: createReplaySpawnSequence([loadRecording('single')]) });
//   const app = await launchMoor();
//   // 在登录页填 be.url、be.token，CA 选 be.caPath
//   be.appLink.blackhole(); be.appLink.restore();   // 断开、恢复应用到网关的连接
//   await be.agentOffline(); await be.agentOnline(); // 让中转端下线、再上线
//   be.gateway.rpcs                                   // 中转端收到的 RPC（方法和参数）
//   const other = await be.connectOtherClient();      // 第二个使用端（client-core），模拟"另一个使用端回答"
//   await be.close();
//
// - 中转端的 homeDir 和 exec 都在沙箱里（prepareSandbox）：假的 claude、python3，HOME、USERPROFILE、CLAUDE_CONFIG_DIR 指向沙箱；
// - 应用经一个 TCP 代理（appLink）连网关；第二个使用端直连网关，不受 appLink 影响；
// - token、CA 都是 test-kit 现生成的假凭据。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { MoorClient } from '../../../packages/client-core/src/index.ts';
import { makeTempDir, startTcpProxy, startTestAgent, startTestGateway } from '../../../packages/test-kit/src/index.ts';
import type { TcpProxy, TestAgent, TestAgentOptions, TestGateway } from '../../../packages/test-kit/src/index.ts';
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
  const agentOptions: TestAgentOptions = { ...options, agentId: AGENT_ID, sandbox: sandbox.home };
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
