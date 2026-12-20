// 每个测试文件的公共收尾：文件里的测试跑完后，按 PID 结束本文件登记过的子进程。
// worker 进程退出时再兜底一次（例如测试中途抛错、被打断）。
import { afterAll } from 'vitest';
import { killTrackedChildren, killTrackedChildrenSync } from './processes.ts';

process.once('exit', killTrackedChildrenSync);

afterAll(async () => {
  await killTrackedChildren();
});
