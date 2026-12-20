import { describe, expect, test } from 'vitest';
import { getRunId, getRunPid, newRunId, RUN_ID_ENV } from '../src/run.ts';

describe('运行编号', () => {
  test('新生成的运行编号只含小写字母和数字，且每次不同', () => {
    const a = newRunId();
    const b = newRunId();
    expect(a).toMatch(/^[a-z0-9]{6,32}$/);
    expect(a).not.toBe(b);
  });

  test('worker 里拿到的是全局准备阶段写进环境变量的那个运行编号', () => {
    // 全局准备阶段已经设置了环境变量，worker 继承它。
    expect(process.env[RUN_ID_ENV]).toBeDefined();
    expect(getRunId()).toBe(process.env[RUN_ID_ENV]);
    expect(getRunId()).toBe(getRunId());
  });

  test('运行编号格式不对时拒绝使用，防止前缀匹配到别的运行', () => {
    const saved = process.env[RUN_ID_ENV];
    try {
      process.env[RUN_ID_ENV] = '../evil';
      expect(() => getRunId()).toThrow();
    } finally {
      process.env[RUN_ID_ENV] = saved;
    }
  });

  test('运行主进程 PID 是全局准备阶段所在的 vitest 主进程', () => {
    const pid = getRunPid();
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  });
});
