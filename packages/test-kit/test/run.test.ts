import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getRunId, getRunPid, initRun, newRunId, RUN_ID_ENV, RUN_PID_ENV } from '../src/run.ts';

/** 改环境变量的测试结束后原样恢复；原来没有的要删掉，不能写成字符串 "undefined"。 */
function restoreEnv(name: string, saved: string | undefined): void {
  if (saved === undefined) delete process.env[name];
  else process.env[name] = saved;
}

describe('运行编号', () => {
  test('新生成的运行编号只含小写字母和数字，且每次不同', () => {
    const a = newRunId();
    const b = newRunId();
    expect(a).toMatch(/^[a-z0-9]{6,32}$/);
    expect(a).not.toBe(b);
  });

  test('worker 里拿到的是全局准备阶段写进环境变量的那个运行编号', () => {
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
      restoreEnv(RUN_ID_ENV, saved);
    }
  });

  test('运行主进程 PID 是全局准备阶段所在的 vitest 主进程，不是 worker 自己', () => {
    const recorded = Number(process.env[RUN_PID_ENV]);
    expect(getRunPid()).toBe(recorded);
    // vitest 默认的 forks 池里 worker 是单独的子进程。
    expect(getRunPid()).not.toBe(process.pid);
  });
});

describe('initRun', () => {
  let savedId: string | undefined;
  let savedPid: string | undefined;

  beforeEach(() => {
    savedId = process.env[RUN_ID_ENV];
    savedPid = process.env[RUN_PID_ENV];
  });

  afterEach(() => {
    restoreEnv(RUN_ID_ENV, savedId);
    restoreEnv(RUN_PID_ENV, savedPid);
  });

  test('没有环境变量时生成运行编号并记下当前进程', () => {
    delete process.env[RUN_ID_ENV];
    delete process.env[RUN_PID_ENV];
    const id = initRun();
    expect(id).toMatch(/^[a-z0-9]{6,32}$/);
    expect(process.env[RUN_ID_ENV]).toBe(id);
    expect(process.env[RUN_PID_ENV]).toBe(String(process.pid));
  });

  test('同一个进程再次调用时沿用同一个运行编号（每个 project 各调一次）', () => {
    delete process.env[RUN_ID_ENV];
    delete process.env[RUN_PID_ENV];
    const first = initRun();
    expect(initRun()).toBe(first);
  });

  test('从别的进程继承来的运行编号和 PID 不沿用，换成新的', () => {
    process.env[RUN_ID_ENV] = 'outerrun1';
    process.env[RUN_PID_ENV] = String(process.pid + 1);
    const id = initRun();
    expect(id).not.toBe('outerrun1');
    expect(process.env[RUN_PID_ENV]).toBe(String(process.pid));
  });
});
