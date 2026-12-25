import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { userDataDir } from '../src/main/user-data.ts';

describe('userDataDir', () => {
  const appData = path.resolve('deepsea-test-appdata', 'Roaming');

  it('有 DEEPSEA_USERDATA 时用它', () => {
    const dir = path.resolve('deepsea-test-userdata');
    expect(userDataDir({ DEEPSEA_USERDATA: dir }, appData)).toBe(dir);
  });

  it('DEEPSEA_USERDATA 是相对路径时解析成绝对路径', () => {
    expect(userDataDir({ DEEPSEA_USERDATA: 'deepsea-test-rel' }, appData)).toBe(path.resolve('deepsea-test-rel'));
  });

  it('没有 DEEPSEA_USERDATA 时用 appData 下的 DeepSea', () => {
    expect(userDataDir({}, appData)).toBe(path.join(appData, 'DeepSea'));
  });

  it('DEEPSEA_USERDATA 为空串时当作没有', () => {
    expect(userDataDir({ DEEPSEA_USERDATA: '' }, appData)).toBe(path.join(appData, 'DeepSea'));
  });

  it('不再认 CR_USERDATA', () => {
    expect(userDataDir({ CR_USERDATA: path.resolve('deepsea-test-old') }, appData)).toBe(path.join(appData, 'DeepSea'));
  });
});
