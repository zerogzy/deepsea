// 单元测试：解析 runner.ps1 的 stdout（manager/src/hyperv/powershell.ts 的 parseRunnerOutput，design.md 决策 2）。
import { describe, expect, test } from 'vitest';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import { parseRunnerOutput } from '../../src/hyperv/powershell.ts';

function opError(fn: () => unknown): HyperVOpError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(HyperVOpError);
    return err as HyperVOpError;
  }
  throw new Error('expected HyperVOpError');
}

describe('parseRunnerOutput', () => {
  test('ok 的结果行', () => {
    expect(parseRunnerOutput('getVmState', '{"ok":true,"result":{"state":"Running"}}\r\n', 0)).toEqual({ state: 'Running' });
  });

  test('有多行时只看最后一个非空行', () => {
    const out = 'WARNING: something\r\n{"ok":false,"error":{"code":"hyperv","message":"x"}}\r\n{"ok":true,"result":1}\r\n\r\n';
    expect(parseRunnerOutput('x', out, 0)).toBe(1);
  });

  test('result 省略时返回 null', () => {
    expect(parseRunnerOutput('x', '{"ok":true}', 0)).toBeNull();
  });

  test('空输出', () => {
    const e = opError(() => parseRunnerOutput('startVm', '', 0));
    expect(e.code).toBe('hyperv');
    expect(e.message).toContain('startVm');
  });

  test('最后一行不是 JSON', () => {
    const e = opError(() => parseRunnerOutput('startVm', '{"ok":true,"result":1}\nnot json\n', 0));
    expect(e.code).toBe('hyperv');
    expect(e.exitCode).toBe(0);
  });

  test('最后一行是 JSON 但不是结果的形状', () => {
    for (const line of ['[]', '1', '"ok"', '{"ok":"yes"}', '{"ok":false}', '{"ok":false,"error":{"code":"weird","message":"m"}}']) {
      expect(opError(() => parseRunnerOutput('x', line, 0)).code).toBe('hyperv');
    }
  });

  test('ok:true 但退出码不是 0 也算失败', () => {
    const e = opError(() => parseRunnerOutput('createVm', '{"ok":true,"result":1}', 2));
    expect(e.exitCode).toBe(2);
    expect(e.message).toContain('exit code 2');
  });

  test('ok:false 带出错误码和参数名', () => {
    const e = opError(() => parseRunnerOutput('removeVm', '{"ok":false,"error":{"code":"bad_param","message":"does not match rule name","param":"name"}}', 1));
    expect(e).toMatchObject({ op: 'removeVm', code: 'bad_param', param: 'name', exitCode: 1 });
  });

  test('param 不像参数名时丢掉', () => {
    const e = opError(() => parseRunnerOutput('x', '{"ok":false,"error":{"code":"bad_param","message":"m","param":"a b; c"}}', 1));
    expect(e.param).toBeUndefined();
  });

  test('permission 错误码原样带出', () => {
    expect(opError(() => parseRunnerOutput('createSwitch', '{"ok":false,"error":{"code":"permission","message":"denied"}}', 1)).code).toBe('permission');
  });
});
