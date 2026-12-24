// 管理端启动入口（p2-manager design.md 决策 2）。三种用法：
//   node manager/src/main.ts --config <manager.json>             配置文件模式（开发、test-kit 和 P3a 用）
//   node manager/src/main.ts init --data-dir <目录> [--skip-acl]   初始化数据目录：从 stdin 读用户名、密码各一行
//   node manager/src/main.ts serve --data-dir <目录>               数据库模式
// 日志写到 stderr，每行一条 JSON。收到 SIGINT、SIGTERM 时关闭后退出。退出码：0 成功，2 用法或输入不对、目录已初始化、
// 数据库版本比代码新，1 其他失败。密码不回显、不进日志和输出。
import { createFirewallCheck } from './infra/firewall-check.ts';
import { StartError, startManager } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { initDataDir, InitError, isInitialized } from './data-dir.ts';
import { startGateway } from './gateway.ts';
import { createLogger } from './log.ts';

const USAGE = [
  '用法：',
  '  node manager/src/main.ts --config <manager.json>',
  '  node manager/src/main.ts init --data-dir <目录> [--skip-acl]',
  '  node manager/src/main.ts serve --data-dir <目录>',
].join('\n');

function usage(): void {
  console.error(USAGE);
  process.exitCode = 2;
}

async function runConfigMode(file: string): Promise<void> {
  const log = createLogger();
  let config;
  try {
    config = loadConfig(file);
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
  onStopSignal(() => gateway.close().then(() => log.info('gateway_stopped')));
}

function onStopSignal(stop: () => Promise<void>): void {
  let stopping = false;
  const handler = (): void => {
    if (stopping) return;
    stopping = true;
    void stop();
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
}

/** 解析 `--data-dir <目录>` 和可选的标志；不认识的参数返回 undefined。 */
function parseDataDirArgs(args: string[], flags: readonly string[]): { dataDir: string; flags: Set<string> } | undefined {
  let dataDir: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--data-dir' && dataDir === undefined && i + 1 < args.length && args[i + 1] !== '') dataDir = args[++i];
    else if (flags.includes(a) && !seen.has(a)) seen.add(a);
    else return undefined;
  }
  return dataDir === undefined ? undefined : { dataDir, flags: seen };
}

/** 从管道读两行（去掉结尾的 \r）。读到 EOF 还不够两行时，缺的为 undefined。 */
function readTwoLinesFromPipe(): Promise<[string | undefined, string | undefined]> {
  return new Promise((resolve) => {
    let buf = '';
    const done = (): void => {
      process.stdin.off('data', onData);
      process.stdin.off('end', done);
      process.stdin.pause();
      const lines = buf.split('\n').map((l) => l.replace(/\r$/, ''));
      resolve([lines[0], lines.length > 1 ? lines[1] : undefined]);
    };
    const onData = (chunk: string): void => {
      buf += chunk;
      if (buf.split('\n').length > 2) done();
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', done);
  });
}

/** 终端上读一行；hidden 为 true 时用 raw 模式读，不回显。 */
function readLineFromTty(prompt: string, hidden: boolean): Promise<string | undefined> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setEncoding('utf8');
    let line = '';
    if (hidden) stdin.setRawMode(true);
    const finish = (value: string | undefined): void => {
      stdin.off('data', onData);
      if (hidden) stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      resolve(value);
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(line);
        if (ch === '\u0003' || ch === '\u0004') return finish(undefined); // Ctrl-C、Ctrl-D
        if (ch === '\u007f' || ch === '\b') line = [...line].slice(0, -1).join('');
        else line += ch;
      }
    };
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function runInit(args: string[]): Promise<void> {
  const parsed = parseDataDirArgs(args, ['--skip-acl']);
  if (parsed === undefined) return usage();
  // 已初始化的目录：先查，不读 stdin、不改任何文件
  if (isInitialized(parsed.dataDir)) {
    console.error('数据目录已初始化，没有做任何改动');
    process.exitCode = 2;
    return;
  }
  let username: string | undefined;
  let password: string | undefined;
  if (process.stdin.isTTY) {
    username = await readLineFromTty('管理员用户名：', false);
    password = username === undefined ? undefined : await readLineFromTty('密码：', true);
  } else {
    [username, password] = await readTwoLinesFromPipe();
  }
  if (username === undefined || password === undefined) {
    console.error('需要两行输入：用户名、密码');
    process.exitCode = 2;
    return;
  }
  try {
    await initDataDir({ dataDir: parsed.dataDir, username, password, skipAcl: parsed.flags.has('--skip-acl') });
  } catch (err) {
    if (err instanceof InitError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
      return;
    }
    // 不打印异常内容：可能带路径以外的东西
    console.error(`初始化失败（${err instanceof Error ? err.name : 'unknown'}${(err as NodeJS.ErrnoException).code ? ` ${(err as NodeJS.ErrnoException).code}` : ''}）`);
    return;
  }
  console.error('数据目录已建好');
  process.exitCode = 0;
}

async function runServe(args: string[]): Promise<void> {
  const parsed = parseDataDirArgs(args, []);
  if (parsed === undefined) return usage();
  const log = createLogger();
  let app;
  try {
    // Windows 上用 Hyper-V 的实现（设置 hyperv.enabled 为假时不用，p3b-vm-access 决策 2）：真的 PowerShell、真的镜像构建
    app = await startManager({ dataDir: parsed.dataDir, logger: log, ...(process.platform === 'win32' ? { hyperv: { firewallCheck: createFirewallCheck() } } : {}) });
  } catch (err) {
    if (err instanceof StartError) {
      console.error(err.message);
      process.exitCode = err.exitCode;
      return;
    }
    log.error('start_failed', { errorName: err instanceof Error ? err.name : 'unknown', code: (err as NodeJS.ErrnoException).code });
    return;
  }
  process.exitCode = 0;
  onStopSignal(() => app.close());
}

async function main(): Promise<void> {
  process.exitCode = 1;
  const args = process.argv.slice(2);
  if (args[0] === 'init') return runInit(args.slice(1));
  if (args[0] === 'serve') return runServe(args.slice(1));
  if (args.length === 2 && args[0] === '--config') return runConfigMode(args[1]!);
  usage();
}

setImmediate(() => void main());
