// ids.ts 里的每个 data-testid 都要在后台网页的文件里出现（p2-manager tasks.md 16.4）：防止改了页面忘了改表，
// 界面测试按表找元素时才报"找不到"。只查字符串是否出现（带引号），不查出现在哪个元素上。
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { IDS } from './ids.ts';

const UI_DIR = new URL('../../src/admin/ui/', import.meta.url);
const sources = ['index.html', 'app.js'].map((f) => readFileSync(new URL(f, UI_DIR), 'utf8')).join('\n');

describe('后台网页的 data-testid 表', () => {
  test('每个值都在 index.html 或 app.js 里以字符串出现', () => {
    const missing = Object.entries(IDS).filter(([, id]) => !sources.includes(`'${id}'`) && !sources.includes(`"${id}"`));
    expect(missing).toEqual([]);
  });

  test('值不重复', () => {
    const values = Object.values(IDS);
    expect(new Set(values).size).toBe(values.length);
  });
});
