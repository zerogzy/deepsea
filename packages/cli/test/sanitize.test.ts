// 终端输出的过滤（design.md 决策 14；统一审查第 1 轮安全-1，客户端）。
import { describe, expect, test } from 'vitest';
import { cleanLine, cleanText, escapeName } from '../src/sanitize.ts';

const ATTACK = 'x\ndeepsea: reconnected\r\n\u001b]52;c;ZWNobyBwd25lZA==\u0007\u001b[2J\u009b31m\u007fend';

describe('cleanLine', () => {
  test('去掉 C0、DEL、C1 全部控制字符，包括换行和制表符', () => {
    expect(cleanLine(ATTACK)).toBe('xdeepsea: reconnected]52;c;ZWNobyBwd25lZA==[2J31mend');
    for (let c = 0; c < 0x20; c++) expect(cleanLine(`a${String.fromCharCode(c)}b`)).toBe('ab');
    for (let c = 0x7f; c <= 0x9f; c++) expect(cleanLine(`a${String.fromCharCode(c)}b`)).toBe('ab');
  });

  test('去掉双向控制字符、零宽字符和行、段分隔符（p1a 统一审查第 1 轮安全-3）', () => {
    const removed = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
    for (const c of removed) expect(cleanLine(`a${String.fromCharCode(c)}b`)).toBe('ab');
    // 把参数倒过来显示的攻击
    expect(cleanLine('rm -rf /tmp/x \u202e/ fr- mr\u202c')).toBe('rm -rf /tmp/x / fr- mr');
    // 范围边界外的字符保留（U+2065、U+206A 是默认可忽略的字符、格式字符，第 2 轮起也去掉，见下一条）
    for (const c of [0x061b, 0x061d, 0x200a, 0x2010, 0x2027, 0x202f, 0xfefe]) {
      const s = `a${String.fromCharCode(c)}b`;
      expect(cleanLine(s)).toBe(s);
    }
  });

  test('按类别去掉其他不可见的字符：格式字符、默认可忽略的字符、韩文填充符、标签字符（统一审查第 2 轮安全2-2）', () => {
    for (const c of ['\u2060', '\u2064', '\u00ad', '\u180e', '\u034f', '\ufe00', '\ufe0f', '\u115f', '\u1160', '\u3164', '\uffa0', '\u{e0041}', '\u{e007f}', '\u206a', '\u2065']) {
      expect(cleanLine(`a${c}b`)).toBe('ab');
    }
    // 可见的韩文、全角空格保留
    for (const s of ['a한b', 'a\u3000b', 'a\u1100b']) expect(cleanLine(s)).toBe(s);
  });

  test('普通文字、中文、emoji 和 U+00A0 之后的字符原样保留', () => {
    const s = 'NO_SUCH_SESSION: 会话不存在 🙂 café ok';
    expect(cleanLine(s)).toBe(s);
  });
});

describe('cleanText', () => {
  test('保留换行和制表符，去掉其他控制字符（含 \\r 和 ESC）', () => {
    expect(cleanText(ATTACK)).toBe('x\ndeepsea: reconnected\n]52;c;ZWNobyBwd25lZA==[2J31mend');
    expect(cleanText('a\tb\nc')).toBe('a\tb\nc');
    for (let c = 0; c < 0x20; c++) {
      const ch = String.fromCharCode(c);
      expect(cleanText(`a${ch}b`)).toBe(ch === '\n' || ch === '\t' ? `a${ch}b` : 'ab');
    }
    for (let c = 0x7f; c <= 0x9f; c++) expect(cleanText(`a${String.fromCharCode(c)}b`)).toBe('ab');
  });
});

describe('cleanText 的双向控制字符', () => {
  test('去掉双向控制字符，保留零宽字符（组合 emoji 要用零宽连接符）', () => {
    for (const c of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(cleanText(`a${String.fromCharCode(c)}b`)).toBe('ab');
    }
    const family = '\u{1F468}\u200d\u{1F469}\u200d\u{1F467}';
    expect(cleanText(`x ${family} y`)).toBe(`x ${family} y`);
    for (const c of [0x200b, 0x200c, 0xfeff, 0x2028, 0x2029, 0x061b, 0x2065, 0x206a]) {
      const s = `a${String.fromCharCode(c)}b`;
      expect(cleanText(s)).toBe(s);
    }
  });
});

describe('escapeName（ls 的名字，p1b design.md 决策 14）', () => {
  test('控制字符（C0、DEL、C1）写成 \\xhh，转义后不含原样的控制字符', () => {
    for (let c = 0; c < 0x20; c++) expect(escapeName(`a${String.fromCharCode(c)}b`)).toBe(`a\\x${c.toString(16).padStart(2, '0')}b`);
    for (let c = 0x7f; c <= 0x9f; c++) expect(escapeName(`a${String.fromCharCode(c)}b`)).toBe(`a\\x${c.toString(16)}b`);
    expect(escapeName('x\ny\u001b[2J')).toBe('x\\x0ay\\x1b[2J');
  });

  test('双向控制字符和其他不可见字符写成 \\u{hhhh}', () => {
    expect(escapeName('a\u202eb')).toBe('a\\u{202e}b');
    expect(escapeName('a\u200bb\u2028c\ufeffd\u3164e')).toBe('a\\u{200b}b\\u{2028}c\\u{feff}d\\u{3164}e');
    // 增补平面的格式字符（标签字符）
    expect(escapeName('a\u{e0041}b')).toBe('a\\u{e0041}b');
  });

  test('反斜杠写成 \\\\，转义写法不会和原样的名字混淆', () => {
    expect(escapeName('a\\b')).toBe('a\\\\b');
    expect(escapeName('a\\x1b')).toBe('a\\\\x1b');
    expect(escapeName('a\\x1b')).not.toBe(escapeName('a\u001b'));
  });

  test('普通名字（含中文、emoji、空格）原样', () => {
    for (const n of ['a.txt', '.hidden', '报告 2026.md', 'x y', '😀', 'café']) expect(escapeName(n)).toBe(n);
  });
});
