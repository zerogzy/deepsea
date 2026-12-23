// 测试分层规则见 scripts/lib/test-layers.ts（design.md 决策 2）。
import { defineConfig } from 'vitest/config';
import type { TestProjectInlineConfiguration } from 'vitest/config';
import { testLayers } from './scripts/lib/test-layers.ts';

const projects: TestProjectInlineConfiguration[] = testLayers({ platform: process.platform, env: process.env }).map(
  (layer) => ({
    extends: true,
    test: {
      name: layer.name,
      include: layer.include,
      exclude: layer.exclude,
      ...(layer.serial ? { fileParallelism: false } : {}),
      ...(layer.timeoutMs !== undefined ? { testTimeout: layer.timeoutMs, hookTimeout: layer.timeoutMs } : {}),
    },
  }),
);

export default defineConfig({
  test: {
    // 各 project 用 extends: true 继承这两项（design.md 决策 5）：
    // 全局准备定运行编号并清理残留临时目录；每个测试文件结束时按 PID 结束登记的子进程。
    globalSetup: ['packages/test-kit/src/global-setup.ts'],
    setupFiles: ['packages/test-kit/src/setup-file.ts'],
    // 同时跑的测试文件最多 6 个：很多集成测试每个文件都要起管理端、中转端、python 沙箱和 bash，
    // 默认的 CPU 数 - 1 个（20 核机器上是 19 个）一起起进程时，Windows 上建进程排队（CPU 并没有满），
    // 连只起一个 node -e 0 的单元测试都超过 5 秒；限到 6 个全部通过，总耗时不变（p1c 16.3 实测）
    maxWorkers: 6,
    projects,
  },
});
