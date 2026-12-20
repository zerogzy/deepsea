// 每个测试文件的公共收尾：文件里的测试跑完后，按 PID 结束本文件登记过的子进程。
// 兜底：worker 正常退出时、以及收到终止信号（Ctrl+C、vitest 结束 worker）时，先同步结束登记的子进程。
// 非 Windows 上子进程自成进程组，终端的 Ctrl+C 不会直接传给它们，所以收到信号时要由这里转达。
// SIGKILL 无法捕获，那种情况下子进程会留下来。
import os from 'node:os';
import { afterAll } from 'vitest';
import { killTrackedChildren, killTrackedChildrenSync } from './processes.ts';

process.once('exit', killTrackedChildrenSync);

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.once(sig, () => {
    killTrackedChildrenSync();
    // 处理完后按原信号的默认行为结束自己。Windows 不支持发送 SIGHUP 等信号（ENOSYS），
    // 发不出去时按"被信号结束"的惯例退出码退出。
    try {
      process.kill(process.pid, sig);
    } catch {
      process.exit(128 + (os.constants.signals[sig] ?? 0));
    }
  });
}

afterAll(async () => {
  await killTrackedChildren();
});
