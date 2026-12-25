// 临时文件名的长度上限（统一审查第 1 轮 F-cli-1、F-agent-4）。
import { describe, expect, test } from 'vitest';
import { FILE_NAME_MAX_BYTES, partFileName } from '../src/index.ts';

const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

describe('partFileName', () => {
  test('名字不长时原样：.<名字>.deepsea-<随机>.part', () => {
    expect(partFileName('report.txt', '0123abcd')).toBe('.report.txt.deepsea-0123abcd.part');
  });

  test('255 字节的名字：截短到总长不超过 255 字节，保留开头', () => {
    const name = 'a'.repeat(255);
    const p = partFileName(name, 'deadbeef');
    expect(bytes(p)).toBe(FILE_NAME_MAX_BYTES);
    expect(p.startsWith('.aaaa')).toBe(true);
    expect(p.endsWith('.deepsea-deadbeef.part')).toBe(true);
  });

  test('多字节字符：按字符截，不切断 UTF-8，总长不超过 255 字节', () => {
    for (const ch of ['中', '😀', 'é']) {
      const p = partFileName(ch.repeat(200), '00000000');
      expect(bytes(p)).toBeLessThanOrEqual(FILE_NAME_MAX_BYTES);
      expect(p).not.toContain('�');
      const head = p.slice(1, p.indexOf('.deepsea-'));
      expect([...head].every((c) => c === ch)).toBe(true);
      // 再多一个字符就超了
      expect(bytes(p) + bytes(ch)).toBeGreaterThan(FILE_NAME_MAX_BYTES);
    }
  });
});
