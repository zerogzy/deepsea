// 托管 frpc 进程（p3b-vm-access design.md 决策 7「进程」；规格 public-entry「托管 frpc 进程」）。
//
// - 启动前校验 frpc.exe 的 SHA-256（verifyBinary）：不在或不对就不启动；
// - 以参数数组启动 `frpc.exe -c <配置文件>`，不经 shell，windowsHide；token 和状态接口的密码只经环境变量；
// - 退出了按退避重启：BACKOFF_INITIAL_MS 起，每次翻倍，最长 BACKOFF_MAX_MS；resetBackoff()（连上以后）清零；
// - stop() 按自己记下的 PID 结束它，不按进程名找；管理端进程没了（Windows 上被直接结束，来不及收拾）时，libuv 把它起的
//   子进程放在 kill-on-close 的作业对象里，frpc 跟着结束（「管理端退出」的两个用例守着，含 frpc 已连上、不再写输出的情况）；
// - stdout、stderr 按行读，最近 RECENT_LINES 行留在内存里；行里的 token 和密码按原文替换掉。
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Logger } from '../log.ts';
import { verifyBinary } from './binary.ts';
import { FRP_ADMIN_PASSWORD_ENV, FRP_TOKEN_ENV } from './config.ts';

export const BACKOFF_INITIAL_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const RECENT_LINES = 200;

export interface FrpcSupervisorOptions {
  /** frpc.exe 的路径。 */
  binaryPath: string;
  /** 写死的 SHA-256。 */
  sha256: string;
  /** frpc 的配置文件（调用方已经写好）。 */
  configPath: string;
  token: string;
  adminPassword: string;
  logger: Logger;
  /** 每次进程启动、退出时调（状态显示用）。 */
  onExit?: (code: number | null) => void;
  /** 每读到一行调（已脱敏）。 */
  onLine?: (line: string) => void;
  /** 退出后重启前再校验一次，不对了（例如被杀毒软件换掉）时调，之后不再重启。 */
  onInvalid?: () => void;
}

export interface FrpcSupervisor {
  /** 校验并启动。校验不过返回 invalid_binary，不启动。 */
  start(): Promise<'started' | 'invalid_binary'>;
  /** 结束自己启动的进程并不再重启；等它退出后返回。 */
  stop(): Promise<void>;
  /** 当前进程的 PID；没在跑时为 undefined。 */
  readonly pid: number | undefined;
  /** 最近的输出行（已脱敏）。 */
  recentLines(): string[];
  /** 连上以后调：下次退出从 BACKOFF_INITIAL_MS 起算。 */
  resetBackoff(): void;
}

/** stop 等进程退出的上限：到了就不再等（进程已经被 kill，只是没收到 exit）。 */
const STOP_WAIT_MS = 5_000;
/** 一行没有换行时最多攒这么多字符就当一行。 */
const LINE_MAX_CHARS = 64 * 1024;

export function createFrpcSupervisor(options: FrpcSupervisorOptions): FrpcSupervisor {
  const { logger } = options;
  const secrets = [options.token, options.adminPassword].filter((x) => x.length > 0);
  const lines: string[] = [];
  let child: ChildProcess | undefined;
  let stopped = false;
  let backoff = BACKOFF_INITIAL_MS;
  let timer: NodeJS.Timeout | undefined;
  let exitWaiters: Array<() => void> = [];

  const scrub = (line: string): string => {
    let out = line;
    for (const x of secrets) out = out.split(x).join('***');
    return out;
  };
  const pushLine = (raw: string): void => {
    const line = scrub(raw.replace(/\r$/, ''));
    if (line === '') return;
    lines.push(line);
    if (lines.length > RECENT_LINES) lines.shift();
    options.onLine?.(line);
  };

  const gone = (c: ChildProcess, code: number | null): void => {
    if (child !== c) return;
    child = undefined;
    const waiters = exitWaiters;
    exitWaiters = [];
    for (const w of waiters) w();
    options.onExit?.(code);
    if (stopped) return;
    logger.warn('frpc_exited', { code, restartInMs: backoff });
    const delay = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    timer = setTimeout(() => {
      timer = undefined;
      void launch().then((r) => {
        if (r === 'invalid_binary') options.onInvalid?.();
      });
    }, delay);
  };

  const spawnOnce = (): void => {
    // 参数数组、不经 shell；token 和状态接口的密码只经环境变量
    const c = spawn(options.binaryPath, ['-c', options.configPath], {
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, [FRP_TOKEN_ENV]: options.token, [FRP_ADMIN_PASSWORD_ENV]: options.adminPassword },
    });
    child = c;
    for (const stream of [c.stdout, c.stderr]) {
      if (stream === null) continue;
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (d: string) => {
        buf += d;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) {
          pushLine(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
        if (buf.length > LINE_MAX_CHARS) {
          pushLine(buf);
          buf = '';
        }
      });
    }
    c.on('error', (err) => {
      logger.warn('frpc_spawn_failed', { errorName: err.name, code: (err as NodeJS.ErrnoException).code ?? null });
      gone(c, null);
    });
    c.once('exit', (code) => gone(c, code));
    logger.info('frpc_started', { pid: c.pid ?? null });
  };

  const launch = async (): Promise<'started' | 'invalid_binary'> => {
    const v = await verifyBinary(options.binaryPath, options.sha256);
    if (stopped) return 'started';
    if (!v.ok) {
      logger.warn('frpc_invalid', { reason: v.reason });
      return 'invalid_binary';
    }
    spawnOnce();
    return 'started';
  };

  return {
    start: launch,
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const c = child;
      if (c === undefined) return;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, STOP_WAIT_MS);
        exitWaiters.push(() => {
          clearTimeout(t);
          resolve();
        });
        // 只结束自己启动的那个进程（ChildProcess.kill 按它的 PID）
        c.kill();
      });
      if (child === c) child = undefined;
    },
    get pid() {
      return child?.pid;
    },
    recentLines: () => [...lines],
    resetBackoff() {
      backoff = BACKOFF_INITIAL_MS;
    },
  };
}
