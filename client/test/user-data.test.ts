import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { userDataDir } from '../src/main/user-data.ts';

describe('userDataDir', () => {
  const appData = path.resolve('moor-test-appdata', 'Roaming');

  it('有 MOOR_USERDATA 时用它', () => {
    const dir = path.resolve('moor-test-userdata');
    expect(userDataDir({ MOOR_USERDATA: dir }, appData)).toBe(dir);
  });

  it('MOOR_USERDATA 是相对路径时解析成绝对路径', () => {
    expect(userDataDir({ MOOR_USERDATA: 'moor-test-rel' }, appData)).toBe(path.resolve('moor-test-rel'));
  });

  it('没有 MOOR_USERDATA 时用 appData 下的 Moor', () => {
    expect(userDataDir({}, appData)).toBe(path.join(appData, 'Moor'));
  });

  it('MOOR_USERDATA 为空串时当作没有', () => {
    expect(userDataDir({ MOOR_USERDATA: '' }, appData)).toBe(path.join(appData, 'Moor'));
  });

  it('不再认 CR_USERDATA', () => {
    expect(userDataDir({ CR_USERDATA: path.resolve('moor-test-old') }, appData)).toBe(path.join(appData, 'Moor'));
  });
});
