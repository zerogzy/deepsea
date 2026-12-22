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
    projects,
  },
});
