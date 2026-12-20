// vitest 全局准备（在 vitest 主进程里运行，每个 project 各一次，可重复执行）：
// - 定下本次的运行编号和主进程 PID，写进环境变量，之后启动的 worker 继承；
// - 清理以前的运行留下、进程已经不在的 `moor-test-*` 临时目录；
// - 结束时删除本次运行的临时目录。
import { getRunId, getRunPid } from './run.ts';
import { cleanupStaleTempDirs, removeRunTempDirs } from './temp.ts';

export default function setup(): () => void {
  const runId = getRunId();
  getRunPid();
  const { removed, failed } = cleanupStaleTempDirs();
  if (removed.length > 0) console.log(`[test-kit] 清理了 ${removed.length} 个残留的测试临时目录`);
  if (failed.length > 0) console.warn(`[test-kit] ${failed.length} 个残留的测试临时目录删除失败：${failed.join(', ')}`);
  return () => {
    removeRunTempDirs(runId);
  };
}
