// 管理端启动入口：node manager/src/main.ts --config <manager.json>
// 日志写到 stderr，每行一条 JSON。收到 SIGINT、SIGTERM 时关闭网关后退出。
import { ConfigError, loadConfig } from './config.ts';
import { startGateway } from './gateway.ts';
import { createLogger } from './log.ts';

const USAGE = '用法：node manager/src/main.ts --config <manager.json>';

async function main(): Promise<void> {
  process.exitCode = 1;
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--config') {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const log = createLogger();
  let config;
  try {
    config = loadConfig(args[1]!);
  } catch (err) {
    // ConfigError 的信息只有字段路径，不含值
    console.error(err instanceof ConfigError ? err.message : '读取配置失败');
    process.exitCode = 2;
    return;
  }
  let gateway;
  try {
    gateway = await startGateway({ config, logger: log });
  } catch (err) {
    log.error('gateway_start_failed', { errorName: err instanceof Error ? err.name : 'unknown', code: (err as NodeJS.ErrnoException).code });
    return;
  }
  process.exitCode = 0;
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void gateway.close().then(() => log.info('gateway_stopped'));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

setImmediate(() => void main());
