// 测试运行编号（design.md 决策 5）。
//
// 一次 vitest 运行共用一个运行编号：全局准备阶段生成后写进环境变量，
// 之后启动的 worker 和测试子进程都继承它。运行编号只含小写字母和数字，
// 这样 `deepsea-test-<运行编号>-` 前缀不会和别的运行编号互相包含。
import { randomBytes } from 'node:crypto';

export const RUN_ID_ENV = 'DEEPSEA_TEST_RUN_ID';
export const RUN_PID_ENV = 'DEEPSEA_TEST_RUN_PID';

export const RUN_ID_PATTERN = /^[a-z0-9]{6,32}$/;

export function newRunId(): string {
  return Date.now().toString(36) + randomBytes(4).toString('hex');
}

/** 当前运行编号；还没有时生成一个并写进环境变量。 */
export function getRunId(): string {
  const existing = process.env[RUN_ID_ENV];
  if (existing !== undefined) {
    if (!RUN_ID_PATTERN.test(existing)) {
      throw new Error(`${RUN_ID_ENV} 格式不对：只能是 6 到 32 个小写字母或数字`);
    }
    return existing;
  }
  const id = newRunId();
  process.env[RUN_ID_ENV] = id;
  return id;
}

/**
 * 这次运行的主进程 PID，写进临时目录的 pid 文件。
 * 全局准备阶段在 vitest 主进程里记下自己的 PID；没有记录时（例如不经 vitest 直接用 test-kit）用当前进程。
 */
export function getRunPid(): number {
  const raw = process.env[RUN_PID_ENV];
  if (raw !== undefined) {
    const pid = Number(raw);
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
  }
  process.env[RUN_PID_ENV] = String(process.pid);
  return process.pid;
}

/**
 * 在一次运行的主进程里（vitest 全局准备阶段）调用，定下这次运行的编号和主进程 PID。
 *
 * 环境变量里已有的值只有在记录的 PID 就是当前进程时才沿用：这说明是同一个 vitest 主进程
 * 在为下一个 project 做准备。否则这些值是从外面继承来的（测试里再起一次 vitest、
 * 开发者的 shell 里残留了变量），沿用会让两次运行共用一个编号，一方结束时删掉另一方的临时目录，
 * 或者让 pid 文件指向一个已经不在的进程，被并发运行当成残留删掉。
 */
export function initRun(): string {
  if (process.env[RUN_PID_ENV] !== String(process.pid)) {
    process.env[RUN_ID_ENV] = newRunId();
    process.env[RUN_PID_ENV] = String(process.pid);
  }
  return getRunId();
}
