// 测试分层（design.md 决策 2；界面层见 p1c-desktop-client 决策 14）：按文件名分成五层，每层一个 vitest project。
//
//   单元        *.test.ts        宿主机
//   集成        *.int.test.ts    宿主机
//   Linux 专有  *.linux.test.ts  开发 VM（只在 Linux 上收集）
//   端到端      *.e2e.test.ts    开发 VM 加宿主机，真实 claude（只在 DEEPSEA_E2E=1 时收集）
//   界面        *.ui.test.ts     宿主机，启动 Electron（只在 Windows 上收集；串行，单个用例 60 秒）
//
// 按平台、按环境排除测试统一写在这里，测试代码里不写 skip。
// 单独成模块（不放在 vitest.config.ts 里），以便单元测试检查分层规则。

/** 只在这几个目录里找测试，不碰 reference/ 和 node_modules/。 */
export const TEST_ROOTS = ['agent', 'client', 'manager', 'packages/*', 'scripts'];
const COMMON_EXCLUDE = ['**/node_modules/**', 'reference/**', '.dev/**'];
const LAYER_SUFFIXES = ['int', 'linux', 'e2e', 'ui'];
/**
 * 只在 Windows 上跑的集成测试：公网入口要真的 frpc.exe、frps.exe 和系统的 tar.exe（p3b-vm-access 决策 7、任务 15.3）；
 * 备份的访问权限要真的 icacls（统一审查 S2）。
 */
export const WINDOWS_ONLY_INTEGRATION = ['manager/test/scenarios/public-entry/**/*.int.test.ts', 'manager/test/backup-acl.int.test.ts'];
/** 界面层单个用例（含启动应用的钩子）的超时。 */
export const UI_TEST_TIMEOUT_MS = 60_000;

export type LayerName = 'unit' | 'integration' | 'linux' | 'e2e' | 'ui';

export interface Layer {
  name: LayerName;
  include: string[];
  exclude: string[];
  /** 为 true 时这一层的文件一个一个跑，不并发启动多个 Electron。 */
  serial?: boolean;
  /** 这一层用例和钩子的超时；不设时用 vitest 的默认值。 */
  timeoutMs?: number;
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
    // 单元层：*.test.ts，但排除其他各层的后缀。
    layer('unit', '*.test.ts', LAYER_SUFFIXES.map((s) => `**/*.${s}.test.ts`)),
    layer('integration', '*.int.test.ts', platform === 'win32' ? [] : WINDOWS_ONLY_INTEGRATION),
  ];
  if (platform === 'linux') layers.push(layer('linux', '*.linux.test.ts'));
  if (env.DEEPSEA_E2E === '1') layers.push(layer('e2e', '*.e2e.test.ts'));
  if (platform === 'win32') layers.push({ ...layer('ui', '*.ui.test.ts'), serial: true, timeoutMs: UI_TEST_TIMEOUT_MS });
  return layers;
}
