// 测试用的中转端：连到 test-kit 的网关，claude 换成按录制回放的模拟进程。
//
// 用法：
//   const gw = await startTestGateway();
//   const agent = await startTestAgent(gw, { claude: loadRecording('single') });
//   const client = await gw.connectClient('client-agent-a');
//   ...
//   await agent.close();
//
// claude 可以是一个脚本（每个会话都用它），也可以是一组脚本（按开会话的顺序依次用，用完后重复最后一个）。
import { startAgent } from '../../../agent/src/agent.ts';
import type { Agent } from '../../../agent/src/agent.ts';
import type { AgentLogger } from '../../../agent/src/connection.ts';
import type { TestGateway } from './gateway.ts';
import type { TcpProxy } from './net.ts';
import { createReplaySpawn } from './replay.ts';
import type { ReplayProcess, ReplayScript } from './replay.ts';
import { testShell } from './shell.ts';

export interface TestAgentOptions {
  /** 以哪台中转端的身份连接，默认 'agent-a'。 */
  agentId?: string;
  /** 模拟 claude 的脚本。 */
  claude: ReplayScript | ReplayScript[];
  /** 回放的时间比例，默认 0（不按录制节奏等待）。 */
  timeScale?: number;
  eventBufferSize?: number;
  interruptTimeoutMs?: number;
  closeTimeoutMs?: number;
  heartbeat?: { intervalMs?: number; timeoutMs?: number };
  /** 默认 { initialMs: 50, maxMs: 200, jitter: 0 }，让重连在测试里很快。 */
  backoff?: { initialMs?: number; maxMs?: number; jitter?: number };
  /** 经这个 TCP 代理连接网关（用来模拟断网）。 */
  via?: TcpProxy;
}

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
  /** 等到中转端连上（管理端已登记上线）。 */
  waitConnected(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function startTestAgent(gw: TestGateway, options: TestAgentOptions): Promise<TestAgent> {
  const agentId = options.agentId ?? 'agent-a';
  const scripts = Array.isArray(options.claude) ? options.claude : [options.claude];
  if (scripts.length === 0) throw new Error('at least one script is required');
  const claudes: ReplayProcess[] = [];
  const logs: LogEntry[] = [];
  const logger: AgentLogger = {
    info: (event, fields) => logs.push({ level: 'info', event, ...(fields === undefined ? {} : { fields }) }),
    warn: (event, fields) => logs.push({ level: 'warn', event, ...(fields === undefined ? {} : { fields }) }),
    error: (event, fields) => logs.push({ level: 'error', event, ...(fields === undefined ? {} : { fields }) }),
  };
  const spawn = (spawnOptions: Parameters<ReturnType<typeof createReplaySpawn>>[0]) => {
    const script = scripts[Math.min(claudes.length, scripts.length - 1)]!;
    return createReplaySpawn(script, { timeScale: options.timeScale ?? 0, onSpawn: (p) => claudes.push(p) })(spawnOptions);
  };
  const port = options.via?.port ?? gw.port;
  const sh = testShell();
  const agent = startAgent({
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
    ...(options.heartbeat === undefined ? {} : { heartbeat: options.heartbeat }),
  });
  const waitConnected = async (timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!agent.connection.connected) {
      if (Date.now() > deadline) throw new Error('agent did not connect');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await waitConnected();
  return { agent, claudes, logs, waitConnected, close: () => agent.close() };
}
