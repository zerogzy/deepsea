// 端到端测试专用的中转端入口（p2-manager tasks 19.1「授权期限配置成 30 秒」）：
//   node scripts/lib/e2e-agent-main.ts --config <agent.json> --sign-in-login-ms <毫秒>
// 只由 e2e-vm-agent.ts 在输入带 signInLoginMs 时启动，生产不用。
//
// 为什么有它：中转端配置文件（agent/src/config.ts）没有授权期限这一项，授权期限只能经 startAgent 的 signIn.timeouts 传；
// 端到端测试不改被测代码，就用这个入口把它传进去。除了 signIn.timeouts，传给 startAgent 的选项和 agent/src/main.ts
// 逐项相同（main.ts 改了这里要跟着改），日志格式、信号处理也相同。
import { startAgent } from '../../agent/src/agent.ts';
import { AgentConfigError, loadAgentConfig } from '../../agent/src/config.ts';
import type { AgentConfig } from '../../agent/src/config.ts';
import type { AgentLogger } from '../../agent/src/connection.ts';
import { parseE2eAgentArgs } from './e2e-vm-input.ts';

const USAGE = '用法：node scripts/lib/e2e-agent-main.ts --config <agent.json> --sign-in-login-ms <毫秒>';

function write(level: string, event: string, fields?: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify({ ...fields, time: new Date().toISOString(), level, event })}\n`);
}

const logger: AgentLogger = {
  info: (event, fields) => write('info', event, fields),
  warn: (event, fields) => write('warn', event, fields),
  error: (event, fields) => write('error', event, fields),
};

function main(): void {
  process.exitCode = 1;
  const parsed = parseE2eAgentArgs(process.argv.slice(2));
  if (parsed === null) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  let config: AgentConfig;
  try {
    config = loadAgentConfig(parsed.config);
  } catch (err) {
    console.error(err instanceof AgentConfigError ? err.message : '读取配置失败');
    process.exitCode = 2;
    return;
  }
  const agent = startAgent({
    managerUrl: config.managerUrl,
    ca: config.ca,
    token: config.token,
    shell: config.shell,
    ...(config.claudePath === undefined ? {} : { claudePath: config.claudePath }),
    ...(config.claudeConfigDir === undefined ? {} : { claudeConfigDir: config.claudeConfigDir }),
    health: { background: true },
    signIn: { timeouts: { loginMs: parsed.loginMs } },
    eventBufferSize: config.eventBufferSize,
    heartbeat: config.heartbeat,
    reclaim: config.reclaim,
    logger,
  });
  process.exitCode = 0;
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void agent.close().then(() => logger.info('agent_stopped'));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

setImmediate(main);
