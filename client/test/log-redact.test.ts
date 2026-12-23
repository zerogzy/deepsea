// log-redact.ts 的单元测试：场景测试（scenarios/desktop-client/log-redact.test.ts）之外的边界情况。秘密都是假的。
import { expect, test } from 'vitest';
import { createRedactor, REDACTED } from '../src/main/log-redact.ts';

test('一个秘密包含另一个时，整段换掉，不留下外面那段的残片', () => {
  const r = createRedactor();
  r.addSecret('moor-abc');
  r.addSecret('moor-abc-long-secret');
  expect(r.redact('x moor-abc-long-secret y moor-abc z')).toBe(`x ${REDACTED} y ${REDACTED} z`);
});

test('空串不算秘密，不会把每个字符之间都换掉', () => {
  const r = createRedactor();
  r.addSecret('');
  expect(r.redact('hello')).toBe('hello');
});

test('留下的末尾按最长的可能开头算：两个秘密开头相同时都接得上', () => {
  const r = createRedactor();
  r.addSecret('moor-key-one');
  r.addSecret('moor-key-two-longer');
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write('a moor-key-t');
  w.write('wo-longer b\n');
  w.flush();
  expect(out.join('')).toBe(`a ${REDACTED} b\n`);
  for (const c of out) expect(c).not.toContain('moor-key');
});

test('一行写完（以换行结尾）就整段写出，不留在缓冲里', () => {
  const r = createRedactor();
  r.addSecret('moor-test-token-plain');
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write('line one\n');
  expect(out).toEqual(['line one\n']);
});
