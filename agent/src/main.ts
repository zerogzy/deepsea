// 中转端启动入口：node agent/src/main.ts --config <agent.json>
// 日志写到 stderr，每行一条 JSON（time、level、event 加字段；字段里没有 token 和对话内容）。
// 收到 SIGINT、SIGTERM 时关闭全部会话和连接后退出。
// 不支持录制：录制只在开发 VM 上用 scripts/sdk-spike.ts 进行（见 agent.ts 文件头）。
import { existsSync } from 'node:fs';
import { startAgent } from './agent.ts';
import { DEFAULT_CONNECTED_FILE } from './version.ts';
import { systemdRunApply, UPGRADE_SCRIPT, UPGRADE_STAGING_DIR } from './upgrade.ts';
import { AgentConfigError, loadAgentConfig } from './config.ts';
import type { AgentConfig } from './config.ts';
import type { AgentLogger } from './connection.ts';

const USAGE = '用法：node agent/src/main.ts --config <agent.json>';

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
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--config') {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  let config: AgentConfig;
  try {
    config = loadAgentConfig(args[1]!);
  } catch (err) {
    // AgentConfigError 的信息只有字段路径或文件的角色，不含值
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
    // 连接器和额度的后台检查（决策 13）：startAgent 默认不跑，这里显式打开
    health: { background: true },
    // 握手成功后写连上标记，升级脚本据此判断新版本连上了（p3b-vm-access 决策 9）。不在 systemd 下运行时目录不在，不写
    connectedFile: DEFAULT_CONNECTED_FILE,
    // 升级（决策 9）：镜像里有升级脚本时才收包，否则 agent.upgrade.* 回 unsupported（开发环境、Windows）
    ...(existsSync(UPGRADE_SCRIPT) ? { upgrade: { stagingDir: UPGRADE_STAGING_DIR, apply: systemdRunApply() } } : {}),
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
