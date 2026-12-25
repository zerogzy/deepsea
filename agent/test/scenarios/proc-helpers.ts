// 只在 Linux 上用的进程查找工具（不是测试文件），供 *.linux.test.ts 检查命令启动的子进程是否已结束。
// 做法和 agent-exec/timeout.linux.test.ts 相同：命令先 export 一个只属于本测试的标记环境变量，子进程继承它，
// 测试扫描 /proc/<pid>/environ 找带标记的进程，不按进程名匹配别人的进程。
// bash 自己的 /proc/<pid>/environ 是启动时的环境，不含运行中 export 的变量，所以只会找到它启动的子进程。
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { getRunId } from '../../../packages/test-kit/src/index.ts';

export const MARK_VAR = 'DEEPSEA_STREAM_TEST_MARK';

const markers: string[] = [];

/** 新的标记（记下来，killMarked 时按 PID 清理）。 */
export function newMarker(): string {
  const m = `${getRunId()}-${randomUUID()}`;
  markers.push(m);
  return m;
}

/** 命令前缀：export 标记变量。 */
export function markPrefix(marker: string): string {
  return `export ${MARK_VAR}=${marker}; `;
}

function hasMarker(pid: string, marker: string): boolean {
  try {
    return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`${MARK_VAR}=${marker}`);
  } catch {
    return false;
  }
}

/** 带标记、还没结束的进程（僵尸进程算已结束）。comm 给出时只认这个进程名。 */
export function liveMarked(marker: string, comm?: string): number[] {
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

/** 等到带标记的 comm 进程恰好有 n 个（确认命令的子进程确实启动了）。 */
export async function waitMarkedCount(marker: string, comm: string, n: number, timeoutMs = 5000): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pids = liveMarked(marker, comm);
    if (pids.length === n) return pids;
    if (Date.now() > deadline) throw new Error(`expected ${n} marked ${comm} processes, found ${pids.length}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 等到带标记的 comm 进程全部结束；期限内没结束就报错，返回还活着的 PID 便于排查。 */
export async function waitMarkedGone(marker: string, comm: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pids = liveMarked(marker, comm);
    if (pids.length === 0) return;
    if (Date.now() > deadline) throw new Error(`marked ${comm} processes still alive after ${timeoutMs} ms: ${pids.join(', ')}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** 测试收尾：按 PID 结束带本测试标记、还活着的进程（实现有问题时会留下来），不碰别人的。 */
export function killMarked(): void {
  for (const m of markers.splice(0)) {
    for (const pid of liveMarked(m)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已经结束
      }
    }
  }
}
