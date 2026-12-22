// HeldOutput：等回答时先不显示的回复文字（p1a design.md 决策 10「等回答时的输出」，统一审查第 3 轮安全3-1）
import { describe, expect, test } from 'vitest';
import { HeldOutput } from '../src/held.ts';

function setup(limit?: number) {
  const out: string[] = [];
  const notes: number[] = [];
  const held = new HeldOutput(
    (t) => out.push(t),
    (n) => {
      notes.push(n);
      out.push(`<omitted ${n}>`);
    },
    limit,
  );
  return { held, out, notes };
}

describe('HeldOutput', () => {
  test('不存时直接写出；存着时不写出，release 后按原顺序一次写出', () => {
    const { held, out } = setup();
    held.out('a');
    expect(out).toEqual(['a']);
    held.hold();
    held.out('b');
    held.out('c\n');
    expect(out).toEqual(['a']);
    held.release();
    expect(out.join('')).toBe('abc\n');
    held.out('d');
    expect(out.join('')).toBe('abc\nd');
  });

  test('没存东西时 release 不写出，也不提示', () => {
    const { held, out, notes } = setup();
    held.hold();
    held.release();
    expect(out).toEqual([]);
    expect(notes).toEqual([]);
  });

  test('正好到上限时不省略', () => {
    const { held, out, notes } = setup(10);
    held.hold();
    held.out('01234');
    held.out('56789');
    held.release();
    expect(out.join('')).toBe('0123456789');
    expect(notes).toEqual([]);
  });

  test('超过上限：只留开头和末尾各一半，中间提示省略了多少；内容和省略数加起来等于原文', () => {
    const { held, out, notes } = setup(10);
    held.hold();
    const text = 'abcdefghijklmnopqrstuvwxyz';
    // 分几段来，覆盖"第一次超过"和"之后继续超过"两种
    for (const part of ['abcdefgh', 'ijklmn', 'opqrstuvwxyz']) held.out(part);
    expect(out).toEqual([]);
    held.release();
    expect(out).toEqual(['abcde', '<omitted 16>', 'vwxyz']);
    expect(notes).toEqual([text.length - 10]);
  });

  test('release 后重新开始计数：下一次存的不受上一次省略的影响', () => {
    const { held, out, notes } = setup(4);
    held.hold();
    held.out('123456');
    held.release();
    expect(out).toEqual(['12', '<omitted 2>', '56']);
    out.length = 0;
    held.hold();
    held.out('ab');
    held.out('cd');
    held.release();
    expect(out.join('')).toBe('abcd');
    expect(notes).toEqual([2]);
  });
});
