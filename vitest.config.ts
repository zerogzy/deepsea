// 测试分层（design.md 决策 2）：按文件名分成四层，每层一个 vitest project。
//
//   单元        *.test.ts        宿主机
//   集成        *.int.test.ts    宿主机
//   Linux 专有  *.linux.test.ts  开发 VM（只在 Linux 上收集）
//   端到端      *.e2e.test.ts    开发 VM 加宿主机，真实 claude（只在 MOOR_E2E=1 时收集）
//
// 按平台、按环境排除测试统一写在这里，测试代码里不写 skip。
import { defineConfig } from 'vitest/config';
import type { TestProjectInlineConfiguration } from 'vitest/config';

// 只在这几个目录里找测试，不碰 reference/ 和 node_modules/。
const ROOTS = ['agent', 'manager', 'packages/*', 'scripts'];
const under = (pattern: string): string[] => ROOTS.map((root) => `${root}/**/${pattern}`);

const LAYER_SUFFIXES = ['int', 'linux', 'e2e'];
const COMMON_EXCLUDE = ['**/node_modules/**', 'reference/**', '.dev/**'];

function layer(name: string, include: string[], extraExclude: string[] = []): TestProjectInlineConfiguration {
  return {
    extends: true,
    test: {
      name,
      include,
      exclude: [...COMMON_EXCLUDE, ...extraExclude],
    },
  };
}

const projects: TestProjectInlineConfiguration[] = [
  // 单元层：*.test.ts，但排除其他三层的后缀。
  layer('unit', under('*.test.ts'), LAYER_SUFFIXES.map((s) => `**/*.${s}.test.ts`)),
  layer('integration', under('*.int.test.ts')),
];

if (process.platform === 'linux') {
  projects.push(layer('linux', under('*.linux.test.ts')));
}

if (process.env.MOOR_E2E === '1') {
  projects.push(layer('e2e', under('*.e2e.test.ts')));
}

export default defineConfig({
  test: {
    // 各 project 用 extends: true 继承这两项（design.md 决策 5）：
    // 全局准备定运行编号并清理残留临时目录；每个测试文件结束时按 PID 结束登记的子进程。
    globalSetup: ['packages/test-kit/src/global-setup.ts'],
    setupFiles: ['packages/test-kit/src/setup-file.ts'],
    projects,
  },
});
