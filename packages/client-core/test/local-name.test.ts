// isUsableLocalName 的单元测试（p1b-files-and-streams 任务 9.4，design.md 决策 11、12）。
// 规则不看当前平台，宿主机（Windows）和开发 VM（Linux，pnpm test:vm 跑 local-name.linux.test.ts）结果相同。
import { describe, expect, test } from 'vitest';
import { isUsableLocalName } from '../src/local-name.ts';
import { UNUSABLE, USABLE } from './local-name-cases.ts';

describe('isUsableLocalName', () => {
  test.each(UNUSABLE)('不能用：%j（%s）', (name) => {
    expect(isUsableLocalName(name)).toBe(false);
  });

  test.each(USABLE)('能用：%j（%s）', (name) => {
    expect(isUsableLocalName(name)).toBe(true);
  });
});
