// 终端输出的过滤（design.md 决策 14；统一审查第 1 轮安全-1，客户端）。
import { describe, expect, test } from 'vitest';
import { cleanLine, cleanText } from '../src/sanitize.ts';

const ATTACK = 'x\nmoor: reconnected\r\n\u001b]52;c;ZWNobyBwd25lZA==\u0007\u001b[2J\u009b31m\u007fend';

describe('cleanLine', () => {
  test('去掉 C0、DEL、C1 全部控制字符，包括换行和制表符', () => {
    expect(cleanLine(ATTACK)).toBe('xmoor: reconnected]52;c;ZWNobyBwd25lZA==[2J31mend');
    for (let c = 0; c < 0x20; c++) expect(cleanLine(`a${String.fromCharCode(c)}b`)).toBe('ab');
    for (let c = 0x7f; c <= 0x9f; c++) expect(cleanLine(`a${String.fromCharCode(c)}b`)).toBe('ab');
  });

  test('普通文字、中文、emoji 和 U+00A0 之后的字符原样保留', () => {
    const s = 'NO_SUCH_SESSION: 会话不存在 🙂 café ok';
    expect(cleanLine(s)).toBe(s);
  });
});

describe('cleanText', () => {
  test('保留换行和制表符，去掉其他控制字符（含 \\r 和 ESC）', () => {
    expect(cleanText(ATTACK)).toBe('x\nmoor: reconnected\n]52;c;ZWNobyBwd25lZA==[2J31mend');
    expect(cleanText('a\tb\nc')).toBe('a\tb\nc');
    for (let c = 0; c < 0x20; c++) {
      const ch = String.fromCharCode(c);
      expect(cleanText(`a${ch}b`)).toBe(ch === '\n' || ch === '\t' ? `a${ch}b` : 'ab');
    }
    for (let c = 0x7f; c <= 0x9f; c++) expect(cleanText(`a${String.fromCharCode(c)}b`)).toBe('ab');
  });
});
