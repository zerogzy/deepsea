import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { testLayers } from './test-layers.ts';
import type { Layer, LayerEnv } from './test-layers.ts';

/** 一个文件被哪些层收集（与 vitest 一样：匹配 include 且不匹配 exclude）。 */
function layersOf(file: string, layers: Layer[]): string[] {
  return layers
    .filter((l) => l.include.some((g) => path.matchesGlob(file, g)) && !l.exclude.some((g) => path.matchesGlob(file, g)))
    .map((l) => l.name);
}

const WINDOWS: LayerEnv = { platform: 'win32', env: {} };
const LINUX: LayerEnv = { platform: 'linux', env: {} };
const ALL: LayerEnv = { platform: 'linux', env: { MOOR_E2E: '1' } };

describe('测试分层', () => {
  test('Windows 上、未设 MOOR_E2E 时只有单元和集成两层', () => {
    expect(testLayers(WINDOWS).map((l) => l.name)).toEqual(['unit', 'integration']);
  });

  test('Linux 上多出 Linux 专有层', () => {
    expect(testLayers(LINUX).map((l) => l.name)).toEqual(['unit', 'integration', 'linux']);
  });

  test('只有 MOOR_E2E 恰好为 1 时才有端到端层', () => {
    expect(testLayers({ platform: 'win32', env: { MOOR_E2E: '1' } }).map((l) => l.name)).toContain('e2e');
    for (const v of ['0', 'true', 'yes', '']) {
      expect(testLayers({ platform: 'linux', env: { MOOR_E2E: v } }).map((l) => l.name)).not.toContain('e2e');
    }
  });

  test.each([
    ['agent/test/a.test.ts', ['unit']],
    ['packages/protocol/test/scenarios/wire-protocol/x.test.ts', ['unit']],
    ['manager/test/b.int.test.ts', ['integration']],
    ['agent/test/exec.linux.test.ts', ['linux']],
    ['packages/cli/test/c.e2e.test.ts', ['e2e']],
    ['scripts/lib/related-args.test.ts', ['unit']],
  ])('%s 只被 %j 收集', (file, expected) => {
    expect(layersOf(file, testLayers(ALL))).toEqual(expected);
  });

  test.each([
    'reference/orca/src/x.test.ts',
    'agent/node_modules/dep/x.test.ts',
    'packages/test-kit/node_modules/vitest/a.int.test.ts',
    '.dev/x.test.ts',
    'docs/x.test.ts',
    'agent/src/index.ts',
  ])('%s 不被任何层收集', (file) => {
    expect(layersOf(file, testLayers(ALL))).toEqual([]);
  });

  test('Windows 上收集不到 Linux 专有测试和端到端测试', () => {
    expect(layersOf('agent/test/exec.linux.test.ts', testLayers(WINDOWS))).toEqual([]);
    expect(layersOf('packages/cli/test/c.e2e.test.ts', testLayers(WINDOWS))).toEqual([]);
  });
});
