import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { testLayers, UI_TEST_TIMEOUT_MS } from './test-layers.ts';
import type { Layer, LayerEnv } from './test-layers.ts';

/** 一个文件被哪些层收集（与 vitest 一样：匹配 include 且不匹配 exclude）。 */
function layersOf(file: string, layers: Layer[]): string[] {
  return layers
    .filter((l) => l.include.some((g) => path.matchesGlob(file, g)) && !l.exclude.some((g) => path.matchesGlob(file, g)))
    .map((l) => l.name);
}

const WINDOWS: LayerEnv = { platform: 'win32', env: {} };
const LINUX: LayerEnv = { platform: 'linux', env: {} };
const ALL: LayerEnv = { platform: 'linux', env: { DEEPSEA_E2E: '1' } };
const WINDOWS_ALL: LayerEnv = { platform: 'win32', env: { DEEPSEA_E2E: '1' } };

describe('测试分层', () => {
  test('Windows 上、未设 DEEPSEA_E2E 时有单元、集成和界面三层', () => {
    expect(testLayers(WINDOWS).map((l) => l.name)).toEqual(['unit', 'integration', 'ui']);
  });

  test('Linux 上不收集界面层', () => {
    expect(testLayers(LINUX).map((l) => l.name)).not.toContain('ui');
    expect(testLayers(ALL).map((l) => l.name)).not.toContain('ui');
    expect(layersOf('client/test/ui/smoke.ui.test.ts', testLayers(ALL))).toEqual([]);
  });

  test('界面层串行跑，单个用例和钩子 60 秒超时；其他层不改并发和超时', () => {
    const layers = testLayers(WINDOWS_ALL);
    const ui = layers.find((l) => l.name === 'ui');
    expect(ui).toMatchObject({ serial: true, timeoutMs: 60_000 });
    expect(UI_TEST_TIMEOUT_MS).toBe(60_000);
    for (const l of layers.filter((x) => x.name !== 'ui')) {
      expect(l.serial).toBeUndefined();
      expect(l.timeoutMs).toBeUndefined();
    }
  });

  test('Linux 上多出 Linux 专有层', () => {
    expect(testLayers(LINUX).map((l) => l.name)).toEqual(['unit', 'integration', 'linux']);
  });

  test('只有 DEEPSEA_E2E 恰好为 1 时才有端到端层', () => {
    expect(testLayers({ platform: 'win32', env: { DEEPSEA_E2E: '1' } }).map((l) => l.name)).toContain('e2e');
    for (const v of ['0', 'true', 'yes', '']) {
      expect(testLayers({ platform: 'linux', env: { DEEPSEA_E2E: v } }).map((l) => l.name)).not.toContain('e2e');
    }
  });

  test.each([
    ['agent/test/a.test.ts', ['unit']],
    ['packages/protocol/test/scenarios/wire-protocol/x.test.ts', ['unit']],
    ['manager/test/b.int.test.ts', ['integration']],
    ['agent/test/exec.linux.test.ts', ['linux']],
    ['packages/cli/test/c.e2e.test.ts', ['e2e']],
    ['scripts/lib/related-args.test.ts', ['unit']],
    ['client/test/user-data.test.ts', ['unit']],
    ['client/test/scenarios/desktop-client/fork.int.test.ts', ['integration']],
  ])('%s 只被 %j 收集', (file, expected) => {
    expect(layersOf(file, testLayers(ALL))).toEqual(expected);
  });

  test('公网入口的集成测试只在 Windows 上收集，同目录的单元测试照常', () => {
    const intFile = 'manager/test/scenarios/public-entry/frpc.int.test.ts';
    const unitFile = 'manager/test/scenarios/public-entry/proxy-protocol.test.ts';
    expect(layersOf(intFile, testLayers(WINDOWS))).toEqual(['integration']);
    expect(layersOf(intFile, testLayers(LINUX))).toEqual([]);
    expect(layersOf(intFile, testLayers({ platform: 'darwin', env: {} }))).toEqual([]);
    expect(layersOf(unitFile, testLayers(LINUX))).toEqual(['unit']);
    // 别的目录的集成测试在 Linux 上照常收集
    expect(layersOf('manager/test/scenarios/gateway-routing/x.int.test.ts', testLayers(LINUX))).toEqual(['integration']);
  });

  test.each([
    ['client/test/ui/smoke.ui.test.ts', ['ui']],
    ['client/test/scenarios/desktop-client/isolation.ui.test.ts', ['ui']],
    ['client/test/user-data.test.ts', ['unit']],
    ['agent/test/a.test.ts', ['unit']],
  ])('Windows 上 %s 只被 %j 收集', (file, expected) => {
    expect(layersOf(file, testLayers(WINDOWS_ALL))).toEqual(expected);
  });

  test.each([
    'reference/orca/src/x.test.ts',
    'agent/node_modules/dep/x.test.ts',
    'packages/test-kit/node_modules/vitest/a.int.test.ts',
    '.dev/x.test.ts',
    'docs/x.test.ts',
    'agent/src/index.ts',
    'client/node_modules/electron/x.ui.test.ts',
    'client/node_modules/dep/x.test.ts',
  ])('%s 不被任何层收集', (file) => {
    expect(layersOf(file, testLayers(ALL))).toEqual([]);
  });

  test('Windows 上收集不到 Linux 专有测试和端到端测试', () => {
    expect(layersOf('agent/test/exec.linux.test.ts', testLayers(WINDOWS))).toEqual([]);
    expect(layersOf('packages/cli/test/c.e2e.test.ts', testLayers(WINDOWS))).toEqual([]);
  });
});
