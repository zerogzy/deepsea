// 接入 token 的哈希和比较（design.md 决策 11）。token 都是测试里现生成的假值。
import { describe, expect, test } from 'vitest';
import { bearerToken, findTokenIndex, generateToken, hashToken, tokenMatches } from '../src/tokens.ts';

describe('generateToken', () => {
  test('43 个 base64url 字符，每次不同', () => {
    const a = generateToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(a);
  });
});

describe('hashToken 和 tokenMatches', () => {
  test('哈希是 64 位小写十六进制，和 sha256 一致', () => {
    expect(hashToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('同一个 token 匹配，不同的、多一个字符的、空串都不匹配', () => {
    const t = generateToken();
    const h = hashToken(t);
    expect(tokenMatches(t, h)).toBe(true);
    expect(tokenMatches(t + 'x', h)).toBe(false);
    expect(tokenMatches(t.slice(1), h)).toBe(false);
    expect(tokenMatches('', h)).toBe(false);
    expect(tokenMatches(generateToken(), h)).toBe(false);
  });

  test('拿哈希本身当 token 不匹配', () => {
    const h = hashToken(generateToken());
    expect(tokenMatches(h, h)).toBe(false);
  });

  test('配置里的哈希格式不对时一律不匹配', () => {
    const t = generateToken();
    const h = hashToken(t);
    expect(tokenMatches(t, h.toUpperCase())).toBe(false);
    expect(tokenMatches(t, h.slice(1))).toBe(false);
    expect(tokenMatches(t, '')).toBe(false);
    expect(tokenMatches(t, t)).toBe(false);
  });
});

describe('findTokenIndex', () => {
  test('返回匹配项的下标，没有匹配返回 -1', () => {
    const tokens = [generateToken(), generateToken(), generateToken()];
    const hashes = tokens.map(hashToken);
    expect(findTokenIndex(tokens[1]!, hashes)).toBe(1);
    expect(findTokenIndex(tokens[2]!, hashes)).toBe(2);
    expect(findTokenIndex(generateToken(), hashes)).toBe(-1);
    expect(findTokenIndex(tokens[0]!, [])).toBe(-1);
  });
});

describe('bearerToken', () => {
  test('取出 Bearer 后面的 token，方案名不分大小写', () => {
    expect(bearerToken('Bearer abc.DEF-1_')).toBe('abc.DEF-1_');
    expect(bearerToken('bearer abc')).toBe('abc');
    expect(bearerToken('BEARER  abc')).toBe('abc');
  });

  test('缺失、别的方案、没有 token、token 里有空格都返回 undefined', () => {
    expect(bearerToken(undefined)).toBeUndefined();
    expect(bearerToken('')).toBeUndefined();
    expect(bearerToken('Basic abc')).toBeUndefined();
    expect(bearerToken('Bearer')).toBeUndefined();
    expect(bearerToken('Bearer ')).toBeUndefined();
    expect(bearerToken('Bearer a b')).toBeUndefined();
    expect(bearerToken('abc')).toBeUndefined();
  });
});
