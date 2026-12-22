// isUsableLocalName 在 Linux 上的结果和宿主机（Windows）相同（p1b-files-and-streams 任务 9.4）。
// 用例表和 local-name.test.ts 共用；规则不看当前平台。
import { expect, test } from 'vitest';
import { isUsableLocalName } from '../src/local-name.ts';
import { UNUSABLE, USABLE } from './local-name-cases.ts';

test('在 Linux 上：表里的名字结果和宿主机相同', () => {
  expect(process.platform).toBe('linux');
  expect(UNUSABLE.filter(([n]) => isUsableLocalName(n))).toEqual([]);
  expect(USABLE.filter(([n]) => !isUsableLocalName(n))).toEqual([]);
});
