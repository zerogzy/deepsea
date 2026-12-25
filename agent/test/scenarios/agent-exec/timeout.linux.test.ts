// 场景测试（Linux 专有）：agent-exec / 命令超时后整组结束 / 命令超时，以及依赖真实 Linux shell 的补充。
// 在开发 VM 里跑（pnpm test:vm）。
//
// 找进程的方法：命令先 export 一个只属于本测试的标记环境变量，再执行规格里的 `sleep 100 & sleep 100; wait`。
// sleep 继承这个变量，测试扫描 /proc/<pid>/environ 找带标记的 sleep，不按进程名匹配别人的进程。
// bash 自己的 /proc/<pid>/environ 是启动时的环境，不含运行中 export 的变量，所以只会找到 sleep。
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getRunId, makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { runExec } from '../../../src/exec.ts';
import { execWithTestShell } from './helpers.ts';

const MARK_VAR = 'DEEPSEA_EXEC_TEST_MARK';
const markers: string[] = [];

let dir: string;
beforeEach(() => {
  dir = makeTempDir('agentexec');
});

function newMarker(): string {
  const m = `${getRunId()}-${randomUUID()}`;
  markers.push(m);
  return m;
}

function hasMarker(pid: string, marker: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`${MARK_VAR}=${marker}`);
  } catch {
    return false;
  }
}

/** 带标记、还没结束的进程（僵尸进程算已结束：它已经不再运行，只等父进程回收）。 */
function liveMarked(marker: string, comm?: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      if (state === 'Z' || state === 'X') continue;
      if (comm !== undefined && readFileSync(`/proc/${name}/comm`, 'utf8').trim() !== comm) continue;
    } catch {
      continue; // 扫描期间退出了
    }
    if (hasMarker(name, marker)) pids.push(Number(name));
  }
  return pids;
}

// 实现有问题时 sleep 会留下来：按 PID 结束带本测试标记的进程，不碰别人的。
afterEach(() => {
  for (const m of markers.splice(0)) {
    for (const pid of liveMarked(m)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已经结束
      }
    }
  }
});

describe('agent-exec / 命令超时后整组结束（Linux）', () => {
  test('agent-exec / 命令超时后整组结束 / 命令超时：约 0.5 秒返回 timedOut，两个 sleep 都已结束', async () => {
    const marker = newMarker();
    const command = `export ${MARK_VAR}=${marker}; sleep 100 & sleep 100; wait`;

    const start = Date.now();
    const pending = execWithTestShell({ command, cwd: dir, timeoutMs: 500 });
    let settled = false;
    const done = pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    // 执行期间记下看到的 sleep，确认两个 sleep 确实启动过，免得"根本没启动"也算通过。
    const seen = new Set<number>();
    while (!settled) {
      for (const pid of liveMarked(marker, 'sleep')) seen.add(pid);
      await Promise.race([done, new Promise((r) => setTimeout(r, 20))]);
    }
    const r = await pending;
    const elapsed = Date.now() - start;

    expect(r.timedOut).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3000);
    expect(seen.size).toBe(2);
    // 返回时两个 sleep 都已结束。
    expect(liveMarked(marker, 'sleep')).toEqual([]);
  });

  test('agent-exec / 命令超时后整组结束 / 命令超时（补充）：返回超时前已产生的输出', async () => {
    const marker = newMarker();
    const command = `export ${MARK_VAR}=${marker}; echo before; echo early >&2; sleep 100 & sleep 100; wait`;
    const r = await execWithTestShell({ command, cwd: dir, timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(r.stdout).toBe('before\n');
    expect(r.stderr).toBe('early\n');
    expect(liveMarked(marker, 'sleep')).toEqual([]);
  });
});

describe('agent-exec / 执行一条命令（Linux）', () => {
  test('agent-exec / 执行一条命令（补充）：默认 shell 参数是 -lc（登录 shell）', async () => {
    const r = await runExec({ command: 'shopt -q login_shell && echo login', cwd: dir }, { shell: '/bin/bash' });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('login\n');
  });

  test('agent-exec / 执行一条命令（补充）：以中转端进程的系统用户身份执行', async () => {
    const r = await execWithTestShell({ command: 'id -u', cwd: dir });
    expect(r.stdout).toBe(`${process.getuid!()}\n`);
  });

  test('agent-exec / 执行一条命令（补充）：没给 cwd 时在中转端进程的 HOME 目录执行', async () => {
    const r = await execWithTestShell({ command: 'pwd' });
    expect(r.stdout).toBe(`${os.homedir()}\n`);
  });

  test('agent-exec / 执行一条命令（补充）：被信号结束时 exitCode 为 null，signal 是信号名', async () => {
    const r = await execWithTestShell({ command: 'kill -KILL $$', cwd: dir });
    expect(r.exitCode).toBeNull();
    expect(r.signal).toBe('SIGKILL');
    expect(r.timedOut).toBe(false);
  });
});
