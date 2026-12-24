// pnpm ci:wait [分支]：等 GitHub Actions 跑完这个分支的最新提交，只打印结果。逻辑见 lib/ci-wait.ts。
// 全部成功以 0 退出；有失败以 1 退出；找不到运行、gh 出错以 2 退出。不推送。
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { ciWait, type CommandResult } from './lib/ci-wait.ts';
import { devLogPath } from './lib/dev-log.ts';
import { REPO_ROOT } from './lib/run-vitest.ts';

/** 单次 gh、git 调用的上限：网络卡住或 gh 等交互输入时不至于一直挂着；超时走 r.error，按 gh 出错以 2 退出。 */
const CALL_TIMEOUT_MS = 120_000;

function run(cmd: string, args: string[]): CommandResult {
  const r = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    timeout: CALL_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error) return { status: null, stdout: '', stderr: r.error.message };
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

process.exitCode = 1;
setImmediate(() => {
  ciWait(process.argv.slice(2), {
    gh: (args) => run('gh', args),
    git: (args) => run('git', args),
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    writeLog: (name, text) => {
      const log = devLogPath(REPO_ROOT, name.replace(/\.log$/, ''));
      writeFileSync(log.abs, text);
      return log.rel;
    },
    print: (line) => console.log(line),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(`ci:wait: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
    },
  );
});
