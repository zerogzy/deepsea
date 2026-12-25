// 管理端日志：一行一条 JSON，名字像凭据的字段在输出前删掉（design.md 决策 11）。值都是假的。
import { describe, expect, test } from 'vitest';
import { createLogger, redactFields } from '../src/log.ts';

function capture() {
  const lines: string[] = [];
  return { lines, log: createLogger((l) => lines.push(l)) };
}

describe('createLogger', () => {
  test('每条是一行 JSON，带 time、level、event 和字段', () => {
    const { lines, log } = capture();
    log.warn('auth_failed', { remote: '127.0.0.1', path: '/agent' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    const e = JSON.parse(lines[0]!);
    expect(e).toMatchObject({ level: 'warn', event: 'auth_failed', remote: '127.0.0.1', path: '/agent' });
    expect(Number.isNaN(Date.parse(e.time))).toBe(false);
  });

  test('删掉 token、authorization 等字段，嵌套的也删', () => {
    const { lines, log } = capture();
    log.info('x', {
      token: 'FAKE-TOKEN-1',
      Authorization: 'Bearer FAKE-TOKEN-2',
      agentToken: 'FAKE-TOKEN-3',
      tokenSha256: 'FAKE-HASH',
      password: 'FAKE-PW',
      nested: { clientSecret: 'FAKE-SECRET', api_key: 'FAKE-KEY', list: [{ cookie: 'FAKE-COOKIE' }], keep: 1 },
      path: '/client',
    });
    const line = lines[0]!;
    for (const v of ['FAKE-TOKEN-1', 'FAKE-TOKEN-2', 'FAKE-TOKEN-3', 'FAKE-HASH', 'FAKE-PW', 'FAKE-SECRET', 'FAKE-KEY', 'FAKE-COOKIE']) {
      expect(line).not.toContain(v);
    }
    expect(JSON.parse(line)).toMatchObject({ path: '/client', nested: { keep: 1 } });
  });

  test('字段不能覆盖 time、level、event', () => {
    const { lines, log } = capture();
    log.error('real', { event: 'fake', level: 'info', time: 'never' });
    const e = JSON.parse(lines[0]!);
    expect(e.event).toBe('real');
    expect(e.level).toBe('error');
    expect(e.time).not.toBe('never');
  });

  test('字段编码失败（循环引用以外的 BigInt）时仍写出一行', () => {
    const { lines, log } = capture();
    log.info('x', { n: 1n });
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'x', note: 'unserializable fields' });
  });

  test('循环引用不会让日志卡住或抛错', () => {
    const { lines, log } = capture();
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => log.info('x', { a })).not.toThrow();
    expect(lines).toHaveLength(1);
  });
});

describe('redactFields', () => {
  test('不改原对象', () => {
    const f = { token: 'FAKE', path: '/agent' };
    expect(redactFields(f)).toEqual({ path: '/agent' });
    expect(f.token).toBe('FAKE');
  });

  test('不误删 agentId、cid、kind、remote 这类正常字段', () => {
    const f = { agentId: 'a', cid: 'c1', kind: 'bytes', remote: '::1', reason: 'not json', errorName: 'TypeError' };
    expect(redactFields(f)).toEqual(f);
  });
});

describe('第二道防线：字符串值里的凭据格式打码（p2-manager 决策 11）', () => {
  const FAKE_CLAUDE = `sk-ant-oat01-${'A1b2C3d4'.repeat(8)}`;
  const FAKE_DEEPSEA = `deepsea_rt_${'x'.repeat(43)}`;

  test('名字正常的字段里出现的两种格式都打码，嵌套和数组里的也打', () => {
    const { lines, log } = capture();
    log.warn('weird', { reason: `got ${FAKE_CLAUDE}`, nested: { list: [FAKE_DEEPSEA, 3] } });
    expect(lines[0]).not.toContain('sk-ant-oat01-');
    expect(lines[0]).not.toContain('deepsea_rt_');
    const e = JSON.parse(lines[0]!);
    expect(e.reason).toBe('got [已打码:claude]');
    expect(e.nested).toEqual({ list: ['[已打码:deepsea]', 3] });
  });

  test('不像凭据的字符串原样', () => {
    expect(redactFields({ reason: 'sk-ant-short', path: 'deepsea_at_abc' })).toEqual({ reason: 'sk-ant-short', path: 'deepsea_at_abc' });
  });
});
