// 测试脚手架、模拟 claude、录制回放。
export { getRunId, getRunPid, initRun, newRunId, RUN_ID_ENV, RUN_PID_ENV } from './run.ts';
export {
  cleanupStaleTempDirs,
  isProcessAlive,
  makeTempDir,
  PID_FILE,
  removeRunTempDirs,
  TEMP_PREFIX,
} from './temp.ts';
export type { CleanupOptions, CleanupResult, MakeTempDirOptions } from './temp.ts';
export { killTrackedChildren, killTrackedChildrenSync, spawnTracked, trackChild, trackedChildren } from './processes.ts';
export type { TrackOptions } from './processes.ts';
