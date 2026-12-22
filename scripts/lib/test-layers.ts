// 测试分层（design.md 决策 2）：按文件名分成四层，每层一个 vitest project。
//
//   单元        *.test.ts        宿主机
//   集成        *.int.test.ts    宿主机
//   Linux 专有  *.linux.test.ts  开发 VM（只在 Linux 上收集）
//   端到端      *.e2e.test.ts    开发 VM 加宿主机，真实 claude（只在 MOOR_E2E=1 时收集）
//
// 按平台、按环境排除测试统一写在这里，测试代码里不写 skip。
// 单独成模块（不放在 vitest.config.ts 里），以便单元测试检查分层规则。

/** 只在这几个目录里找测试，不碰 reference/ 和 node_modules/。 */
export const TEST_ROOTS = ['agent', 'client', 'manager', 'packages/*', 'scripts'];
const COMMON_EXCLUDE = ['**/node_modules/**', 'reference/**', '.dev/**'];
const LAYER_SUFFIXES = ['int', 'linux', 'e2e'];

export type LayerName = 'unit' | 'integration' | 'linux' | 'e2e';

export interface Layer {
  name: LayerName;
  include: string[];
  exclude: string[];
}

const under = (pattern: string): string[] => TEST_ROOTS.map((root) => `${root}/**/${pattern}`);

function layer(name: LayerName, pattern: string, extraExclude: string[] = []): Layer {
  return { name, include: under(pattern), exclude: [...COMMON_EXCLUDE, ...extraExclude] };
}

export interface LayerEnv {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}

/** 当前环境下要定义的测试层。 */
export function testLayers({ platform, env }: LayerEnv): Layer[] {
  const layers = [
    // 单元层：*.test.ts，但排除其他三层的后缀。
    layer('unit', '*.test.ts', LAYER_SUFFIXES.map((s) => `**/*.${s}.test.ts`)),
    layer('integration', '*.int.test.ts'),
  ];
  if (platform === 'linux') layers.push(layer('linux', '*.linux.test.ts'));
  if (env.MOOR_E2E === '1') layers.push(layer('e2e', '*.e2e.test.ts'));
  return layers;
}
