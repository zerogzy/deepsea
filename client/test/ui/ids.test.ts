// ids.ts 本身：testid 不重复，都是小写字母、数字和连字符。
import { expect, test } from 'vitest';
import { allTestIds, ATTRS } from './ids.ts';

test('testid 不重复', () => {
  const all = allTestIds();
  expect(all.length).toBeGreaterThan(0);
  expect(new Set(all).size).toBe(all.length);
});

test('testid 是小写字母、数字和连字符', () => {
  for (const id of allTestIds()) expect(id).toMatch(/^[a-z][a-z0-9-]*$/);
});

test('区分同类元素的属性都是 data-* 且不重复', () => {
  const attrs = Object.values(ATTRS);
  for (const a of attrs) expect(a).toMatch(/^data-[a-z][a-z-]*$/);
  expect(new Set(attrs).size).toBe(attrs.length);
  expect(attrs).not.toContain('data-testid');
});
