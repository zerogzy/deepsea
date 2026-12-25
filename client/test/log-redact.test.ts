// log-redact.ts 的单元测试：场景测试（scenarios/desktop-client/log-redact.test.ts）之外的边界情况。秘密都是假的。
import { expect, test } from 'vitest';
import { createRedactor, REDACTED } from '../src/main/log-redact.ts';

test('一个秘密包含另一个时，整段换掉，不留下外面那段的残片', () => {
  const r = createRedactor();
  r.addSecret('deepsea-abc');
  r.addSecret('deepsea-abc-long-secret');
  expect(r.redact('x deepsea-abc-long-secret y deepsea-abc z')).toBe(`x ${REDACTED} y ${REDACTED} z`);
});

test('removeSecret 之后不再按它精确替换，别的秘密照旧（第 1 轮审查 D5：过期的票据移出集合）', () => {
  const r = createRedactor();
  r.addSecret('deepsea-test-expired-ticket');
  r.addSecret('deepsea-test-password');
  r.removeSecret('deepsea-test-expired-ticket');
  expect(r.redact('a deepsea-test-expired-ticket b deepsea-test-password c')).toBe(`a deepsea-test-expired-ticket b ${REDACTED} c`);
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  // 末尾不再当成已移除秘密的开头留着等下一次写入
  w.write('x deepsea-test-exp');
  expect(out.join('')).toBe('x deepsea-test-exp');
  r.removeSecret('deepsea-test-not-added');
  expect(r.redact('deepsea-test-password')).toBe(REDACTED);
});

test('空串不算秘密，不会把每个字符之间都换掉', () => {
  const r = createRedactor();
  r.addSecret('');
  expect(r.redact('hello')).toBe('hello');
});

test('留下的末尾按最长的可能开头算：两个秘密开头相同时都接得上', () => {
  const r = createRedactor();
  r.addSecret('deepsea-key-one');
  r.addSecret('deepsea-key-two-longer');
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write('a deepsea-key-t');
  w.write('wo-longer b\n');
  w.flush();
  expect(out.join('')).toBe(`a ${REDACTED} b\n`);
  for (const c of out) expect(c).not.toContain('deepsea-key');
});

// p2-manager 决策 17：没登记到的记住登录的凭据、票据，按格式兜住。下面的串只是格式像，都是假的。
const FAKE_RT = `deepsea_rt_${'A'.repeat(20)}-_${'b'.repeat(21)}`;
const FAKE_TK = `deepsea_tk_${'9'.repeat(43)}`;

test('格式规则：deepsea_rt_、deepsea_tk_ 开头的串没登记也整段换掉', () => {
  const r = createRedactor();
  expect(r.redact(`refresh=${FAKE_RT} ticket="${FAKE_TK}"`)).toBe(`refresh=${REDACTED} ticket="${REDACTED}"`);
  // 只是前缀、或者只是单词里有 deepsea 的，不动
  expect(r.redact('deepsealand deepsea_ deepsea_rx_abc')).toBe('deepsealand deepsea_ deepsea_rx_abc');
});

test('格式规则：切在两次写入之间的凭据，在任何位置切开都整段换掉，不漏出片段', () => {
  for (const secret of [FAKE_RT, FAKE_TK]) {
    const line = `a ${secret} b\n`;
    for (let cut = 1; cut < line.length; cut++) {
      const r = createRedactor();
      const out: string[] = [];
      const w = r.writer((t) => out.push(t));
      w.write(line.slice(0, cut));
      w.write(line.slice(cut));
      w.flush();
      expect(out.join(''), `cut at ${cut}`).toBe(`a ${REDACTED} b\n`);
      for (const c of out) expect(c, `cut at ${cut}`).not.toMatch(/[A9b]{6,}/);
    }
  }
});

test('格式规则：写入以凭据结尾时先留着，flush 时换掉再写出', () => {
  const r = createRedactor();
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write(`token ${FAKE_TK}`);
  expect(out.join('')).toBe('token ');
  w.flush();
  expect(out.join('')).toBe(`token ${REDACTED}`);
});

test('末尾是普通的 d、deeps 时也只是暂留，下一次写入或 flush 时原样写出', () => {
  const r = createRedactor();
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write('hello deeps');
  // 前提：末尾像凭据前缀的开头，确实暂留了
  expect(out.join('')).toBe('hello ');
  w.write('ide and more d');
  expect(out.join('')).toBe('hello deepside and more ');
  w.flush();
  expect(out.join('')).toBe('hello deepside and more d');
});

test('已知秘密和格式规则一起：已知的先精确替换', () => {
  const r = createRedactor();
  r.addSecret('deepsea-test-pass-plain');
  expect(r.redact(`pw=deepsea-test-pass-plain rt=${FAKE_RT}`)).toBe(`pw=${REDACTED} rt=${REDACTED}`);
});

test('一行写完（以换行结尾）就整段写出，不留在缓冲里', () => {
  const r = createRedactor();
  r.addSecret('deepsea-test-token-plain');
  const out: string[] = [];
  const w = r.writer((t) => out.push(t));
  w.write('line one\n');
  expect(out).toEqual(['line one\n']);
});
