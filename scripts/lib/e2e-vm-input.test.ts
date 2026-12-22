import { expect, test } from 'vitest';
import { parseE2eVmInput } from './e2e-vm-input.ts';

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
const valid = { runId: 'r1abc9', port: 40000, ca: CA, token: 'fake-token-0123' };

test('合法输入原样返回', () => {
  expect(parseE2eVmInput(JSON.stringify(valid))).toEqual(valid);
});

test.each([
  ['裸字符串', '"SECRETfaketoken123"'],
  ['非法 JSON，token 在前面', '{"token":SECRETfaketoken123}'],
  ['非法 JSON，token 在后面', '{"runId":"r1","port":1,"token":"SECRETfaketoken123"'],
  ['非法字符开头', 'SECRETfaketoken123'],
  ['数组', '["SECRETfaketoken123"]'],
  ['token 含空白', JSON.stringify({ ...valid, token: 'SECRET faketoken' })],
  ['runId 不合法', JSON.stringify({ ...valid, runId: '../SECRETfaketoken', token: 'SECRETfaketoken123' })],
  ['端口越界', JSON.stringify({ ...valid, port: 70000, token: 'SECRETfaketoken123' })],
])('非法输入（%s）报错，错误信息不含输入内容', (_name, line) => {
  let message = '';
  expect(() => {
    try {
      parseE2eVmInput(line);
    } catch (err) {
      message = (err as Error).message;
      throw err;
    }
  }).toThrow();
  expect(message).not.toMatch(/SECRET/i);
  expect(message).not.toContain('faketoken');
});

test('reclaim 可选，合法时原样返回', () => {
  const withReclaim = { ...valid, reclaim: { idleMs: 15000, unattendedMs: 0 } };
  expect(parseE2eVmInput(JSON.stringify(withReclaim))).toEqual(withReclaim);
  expect(parseE2eVmInput(JSON.stringify({ ...valid, reclaim: {} }))).toEqual({ ...valid, reclaim: {} });
});

test.each([
  ['不是对象', 5],
  ['负数', { idleMs: -1 }],
  ['小数', { idleMs: 1.5 }],
  ['超过 2147483647', { unattendedMs: 2 ** 31 }],
  ['不是数', { idleMs: '1000' }],
  ['多余的键', { idleMs: 1000, extra: 1 }],
])('reclaim %s 时报错', (_name, reclaim) => {
  expect(() => parseE2eVmInput(JSON.stringify({ ...valid, reclaim }))).toThrow('bad reclaim');
});

// 10.4 第 2 轮安全审查 S4：和 test-kit 的运行编号规则一致（小写字母和数字），前缀不会互相包含
test.each(['R1ABC9', 'r1-abc9', 'abc', 'a'.repeat(33)])('runId %s 不合法', (runId) => {
  expect(() => parseE2eVmInput(JSON.stringify({ ...valid, runId }))).toThrow('bad runId');
});
