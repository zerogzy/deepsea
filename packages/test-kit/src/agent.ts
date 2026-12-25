// 测试用的中转端：连到 test-kit 的网关，claude 换成按录制回放的模拟进程。
//
// 用法：
//   const gw = await startTestGateway();
//   const agent = await startTestAgent(gw, { claude: loadRecording('single') });
//   const client = await gw.connectClient('client-agent-a');
//   ...
//   await agent.close();
//
// claude 可以是一个脚本（每个会话都用它），也可以是一组脚本（按开会话的顺序依次用，用完后重复最后一个），
// 还可以是 createReplaySpawnSequence 的结果（第 n 次启动 claude 用第 n 份，超出时以 1 退出；
// 它的 spawns 记下每次启动的参数，P1a 的测试据此断言 --resume、--session-id、--permission-mode、--model）。
// 注意一组脚本按"开会话"计数，休眠后接上（再启动一次 claude）也算一次启动：要区分启动次数的测试用 sequence。
import { startAgent } from '../../../agent/src/agent.ts';
import type { Agent } from '../../../agent/src/agent.ts';
import type { AgentLogger } from '../../../agent/src/connection.ts';
import type { TestGateway } from './gateway.ts';
import type { TcpProxy } from './net.ts';
import { createCliReplay, createReplaySpawn } from './replay.ts';
import type { CliReplay, ReplayProcess, ReplayScript, ReplaySpawnSequence } from './replay.ts';
import type { FindConversation, FindMessage, ReclaimOptions } from '../../../agent/src/sessions.ts';
import { sandboxShell } from './sandbox.ts';
import { testShell } from './shell.ts';
import { makeTempDir } from './temp.ts';
import type { SignInTimeouts } from '../../../agent/src/sign-in/sign-in-manager.ts';
import type { HealthTimeouts } from '../../../agent/src/health.ts';
import type { UpgradeOptions } from '../../../agent/src/upgrade.ts';
import type { QuotaFetch } from '../../../agent/src/quota.ts';
import path from 'node:path';

export interface TestAgentOptions {
  /** 以哪台中转端的身份连接，默认 'agent-a'。 */
  agentId?: string;
  /** 模拟 claude 的脚本，见文件头。 */
  claude: ReplayScript | ReplayScript[] | ReplaySpawnSequence;
  /** 回放的时间比例，默认 0（不按录制节奏等待）。 */
  timeScale?: number;
  eventBufferSize?: number;
  interruptTimeoutMs?: number;
  closeTimeoutMs?: number;
  /** 控制指令的期限（中转端默认 30000）。 */
  controlTimeoutMs?: number;
  /** 回收时长（中转端默认 30 分钟、24 小时）。 */
  reclaim?: Partial<ReclaimOptions>;
  /** 查会话记录的假实现（宿主机上没有真实的会话记录）。 */
  findConversation?: FindConversation;
  /** 查分叉点消息的假实现（p1c design.md 决策 6）。 */
  findMessage?: FindMessage;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  /** 默认 { initialMs: 50, maxMs: 200, jitter: 0 }，让重连在测试里很快。 */
  backoff?: { initialMs?: number; maxMs?: number; jitter?: number };
  /** 文件操作的家目录（相对路径的基准）；文件操作的测试传临时目录，默认中转端用 os.homedir()。 */
  homeDir?: string;
  /** 经这个 TCP 代理连接网关（用来模拟断网）。 */
  via?: TcpProxy;
  /**
   * 沙箱目录（p1c design.md 决策 14）：给出时 exec 用 sandboxShell(sandbox)，命令的 HOME、USERPROFILE、
   * CLAUDE_CONFIG_DIR 都在沙箱里，PATH 最前面是 <沙箱>/bin；homeDir 没给时也用它。
   */
  sandbox?: string;
  /**
   * claude 命令行的回放（createCliReplay，p2-manager 决策 15、18）。不给时用一份没有录制的回放：
   * 任何 claude 命令行都以 1 退出、记进 TestAgent.cli.errors，测试里绝不启动真的 claude。
   */
  cli?: CliReplay;
  /**
   * Claude 授权（p2-manager 决策 12）：期限用短时长测；BROWSER 临时目录的父目录不给时用一个 deepsea-test- 开头的临时目录
   * （测试只碰 deepsea-test- 开头的资源）。
   */
  signIn?: { timeouts?: Partial<SignInTimeouts>; browserParentDir?: string };
  /**
   * claude 的配置目录（p2-manager 决策 15）。不给时用 <沙箱>/.claude（给了 sandbox 时），否则一个 deepsea-test- 开头的空临时目录：
   * 测试里的中转端绝不读本机真实的 ~/.claude。
   */
  claudeConfigDir?: string;
  /**
   * 健康信息（p2-manager 决策 13）。background 默认 false：后台检查会启动 claude 命令行，打乱按 cli.spawns 个数断言的测试；
   * 测后台检查的用例显式打开。fetchQuota 默认是一个总是失败的假实现（额度记为 network 失败），测试绝不访问真实网络。
   * versionFile、lastUpgradeFile：版本文件和最近一次升级的结果文件（p3b-vm-access 决策 9）；不给时用中转端的默认位置。
   */
  health?: {
    fetchQuota?: QuotaFetch;
    background?: boolean;
    backgroundIntervalMs?: number;
    timeouts?: Partial<HealthTimeouts>;
    versionFile?: string;
    lastUpgradeFile?: string;
  };
  /** 握手成功后写版本的文件（决策 9）；不给时不写。 */
  connectedFile?: string;
  /** 升级收包（p3b-vm-access 决策 9）：暂存目录和假的 apply。不给时升级方法回 unsupported。 */
  upgrade?: UpgradeOptions;
}

/** 默认的额度请求：不访问网络，直接失败。 */
const offlineQuotaFetch: QuotaFetch = () => Promise.reject(new Error('deepsea-test: network disabled'));

export interface LogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  fields?: Record<string, unknown>;
}

export interface TestAgent {
  readonly agent: Agent;
  /** 每次开会话启动的模拟 claude 进程，按启动顺序。 */
  readonly claudes: ReplayProcess[];
  /** 中转端写的日志。 */
  readonly logs: LogEntry[];
  /** claude 命令行的回放（传入的那份，或默认的空回放）：spawns 记下每次启动的参数和环境变量。 */
  readonly cli: CliReplay;
  /** 中转端用的 claude 配置目录（会话记录在它下面的 projects；测用量扫描的用例往这里放文件）。 */
  readonly claudeConfigDir: string;
  /** 等到中转端连上（管理端已登记上线）。 */
  waitConnected(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * 中转端连到哪里：测试网关本身，或测试管理端的 agentTarget(凭据)（中转端入口的端口、CA，agentToken 总是回那个凭据）。
 */
export type AgentTarget = Pick<TestGateway, 'port' | 'ca' | 'agentToken'>;

export async function startTestAgent(gw: AgentTarget, options: TestAgentOptions): Promise<TestAgent> {
  const agentId = options.agentId ?? 'agent-a';
  const sequence = 'spawn' in options.claude ? options.claude : undefined;
  const scripts = sequence !== undefined ? [] : Array.isArray(options.claude) ? options.claude : [options.claude as ReplayScript];
  if (sequence === undefined && scripts.length === 0) throw new Error('at least one script is required');
  const claudes: ReplayProcess[] = [];
  const logs: LogEntry[] = [];
  const logger: AgentLogger = {
    info: (event, fields) => logs.push({ level: 'info', event, ...(fields === undefined ? {} : { fields }) }),
    warn: (event, fields) => logs.push({ level: 'warn', event, ...(fields === undefined ? {} : { fields }) }),
    error: (event, fields) => logs.push({ level: 'error', event, ...(fields === undefined ? {} : { fields }) }),
  };
  const spawn = (spawnOptions: Parameters<ReturnType<typeof createReplaySpawn>>[0]) => {
    if (sequence !== undefined) {
      const proc = sequence.spawn(spawnOptions) as ReplayProcess;
      claudes.push(proc);
      return proc;
    }
    const script = scripts[Math.min(claudes.length, scripts.length - 1)]!;
    return createReplaySpawn(script, { timeScale: options.timeScale ?? 0, onSpawn: (p) => claudes.push(p) })(spawnOptions);
  };
  const port = options.via?.port ?? gw.port;
  const sh = options.sandbox !== undefined ? (({ shell, shellArgs }) => ({ path: shell, args: shellArgs }))(sandboxShell(options.sandbox)) : testShell();
  const homeDir = options.homeDir ?? options.sandbox;
  const cli = options.cli ?? createCliReplay([]);
  const claudeConfigDir = options.claudeConfigDir ?? (options.sandbox !== undefined ? path.join(options.sandbox, '.claude') : makeTempDir('claude-config'));
  const agent = startAgent({
    spawnClaudeCli: cli.spawn,
    signIn: { ...options.signIn, browserParentDir: options.signIn?.browserParentDir ?? makeTempDir('sign-in') },
    claudeConfigDir,
    health: { background: false, fetchQuota: offlineQuotaFetch, ...options.health },
    managerUrl: `wss://localhost:${port}/agent`,
    ca: gw.ca,
    token: gw.agentToken(agentId),
    shell: sh.path,
    shellArgs: sh.args,
    spawnClaudeCodeProcess: spawn,
    logger,
    backoff: { initialMs: 50, maxMs: 200, jitter: 0, ...options.backoff },
    ...(options.eventBufferSize === undefined ? {} : { eventBufferSize: options.eventBufferSize }),
    ...(options.interruptTimeoutMs === undefined ? {} : { interruptTimeoutMs: options.interruptTimeoutMs }),
    ...(options.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: options.closeTimeoutMs }),
    ...(options.controlTimeoutMs === undefined ? {} : { controlTimeoutMs: options.controlTimeoutMs }),
    ...(options.reclaim === undefined ? {} : { reclaim: options.reclaim }),
    ...(options.findConversation === undefined ? {} : { findConversation: options.findConversation }),
    ...(options.findMessage === undefined ? {} : { findMessage: options.findMessage }),
    ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(options.connectedFile === undefined ? {} : { connectedFile: options.connectedFile }),
    ...(options.upgrade === undefined ? {} : { upgrade: options.upgrade }),
  });
  const waitConnected = async (timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!agent.connection.connected) {
      if (Date.now() > deadline) throw new Error('agent did not connect');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await waitConnected();
  return { agent, claudes, logs, cli, claudeConfigDir, waitConnected, close: () => agent.close() };
}
