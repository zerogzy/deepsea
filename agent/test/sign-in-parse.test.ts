// 中转端的授权链接识别和 code 检查（p2-manager design.md 决策 12；tasks 11.5、11.1 第 3、4 项）。
import { describe, expect, test } from 'vitest';
import { isIncompleteCodeMessage, isSignInLink, isValidCode, parseSignInLink, stripAnsi } from '../src/sign-in/claude-pasted-code-login.ts';

const GOOD = 'https://claude.ai/oauth/authorize?code=true&client_id=x&state=y';

describe('链接识别', () => {
  test('合格的：claude.ai 和 claude.com，两种路径，没有 redirect_uri 或回调不是本机', () => {
    for (const u of [
      GOOD,
      'https://claude.com/cai/oauth/authorize?x=1',
      'https://claude.ai/cai/oauth/authorize',
      'https://claude.com/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback',
    ]) {
      expect(isSignInLink(u), u).toBe(true);
      expect(parseSignInLink(`visit: ${u}`), u).toBe(u);
    }
  });

  test('协议不对', () => {
    expect(isSignInLink('http://claude.ai/oauth/authorize?x=1')).toBe(false);
    expect(parseSignInLink('http://claude.ai/oauth/authorize?x=1')).toBeNull();
  });

  test('主机不对：别的主机、子域名、后缀', () => {
    for (const u of [
      'https://example.invalid/oauth/authorize?x=1',
      'https://evil.claude.ai/oauth/authorize?x=1',
      'https://claude.ai.example.invalid/oauth/authorize?x=1',
      'https://claude.co/oauth/authorize?x=1',
    ]) {
      expect(isSignInLink(u), u).toBe(false);
    }
  });

  test('路径不对', () => {
    for (const u of ['https://claude.ai/oauth/authorize/x', 'https://claude.ai/login', 'https://claude.ai/', 'https://claude.ai/OAUTH/authorize']) {
      expect(isSignInLink(u), u).toBe(false);
    }
  });

  test('回调是本机：localhost、127.0.0.1、[::1]，大小写不同也算；redirect_uri 解析不了的也不收', () => {
    for (const cb of ['http://localhost:54545/callback', 'http://LOCALHOST/cb', 'https://127.0.0.1/cb', 'http://[::1]:8080/cb', 'not a url']) {
      const u = `https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(cb)}`;
      expect(isSignInLink(u), cb).toBe(false);
    }
  });

  // 第 1 轮审查 B7 前半、C5：按解析出的地址判断本机，各种写法都算；redirect_uri 只能出现一次
  test.each([
    'http://localhost./cb',
    'http://LocalHost../cb',
    'http://foo.localhost/cb',
    'http://a.b.LOCALHOST./cb',
    'http://127.0.0.2/cb',
    'http://127.255.255.254:9/cb',
    'http://127.1/cb',
    'http://0x7f.0.0.1/cb',
    'http://2130706433/cb',
    'http://127.0.0.1./cb',
    'http://0.0.0.0/cb',
    'http://0/cb',
    'http://[::]/cb',
    'http://[0:0:0:0:0:0:0:1]/cb',
    'http://[::ffff:127.0.0.1]/cb',
    'http://[::ffff:7f00:2]/cb',
    'http://[::ffff:0.0.0.0]/cb',
    'myapp://localhost/cb',
    'myapp://127.1/cb',
    'myapp://[::1]/cb',
    'file:///tmp/cb',
  ])('回调 %s 算本机，不收', (cb) => {
    expect(isSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(cb)}`), cb).toBe(false);
  });

  test.each([
    'https://platform.claude.com/oauth/code/callback',
    'http://localhost.example.invalid/cb',
    'http://notlocalhost/cb',
    'http://128.0.0.1/cb',
    'http://10.0.0.1/cb',
    'http://[::2]/cb',
    'http://[::ffff:8.8.8.8]/cb',
    'http://[2001:db8::1]/cb',
  ])('回调 %s 不是本机，收', (cb) => {
    expect(isSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(cb)}`), cb).toBe(true);
  });

  test('redirect_uri 出现两次不收（哪怕两个都不是本机）', () => {
    const ok = encodeURIComponent('https://platform.claude.com/oauth/code/callback');
    const local = encodeURIComponent('http://localhost:1/cb');
    expect(isSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${ok}&redirect_uri=${local}`)).toBe(false);
    expect(isSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${ok}&redirect_uri=${ok}`)).toBe(false);
  });

  test('一行里有 ANSI 控制序列时照样识别；返回的链接不带控制序列', () => {
    const line = `\x1b[1m\x1b[36m${GOOD}\x1b[0m\x1b]8;;\x07 `;
    expect(parseSignInLink(line)).toBe(GOOD);
    expect(stripAnsi('\x1b[2K\x1b[1Gabc')).toBe('abc');
  });

  test('同一行先有不合格的、后有合格的：取合格的那条', () => {
    expect(parseSignInLink(`https://example.invalid/oauth/authorize?x=1 ${GOOD}`)).toBe(GOOD);
  });

  test('没有链接的行返回 null', () => {
    expect(parseSignInLink('Paste code here if prompted > ')).toBeNull();
  });
});

describe('code 不完整的提示', () => {
  test('不区分大小写，带 ANSI 也认；别的话不算', () => {
    expect(isIncompleteCodeMessage("That doesn't look like the full code. Copy all of it")).toBe(true);
    expect(isIncompleteCodeMessage("\x1b[31mTHAT DOESN'T LOOK LIKE THE FULL CODE\x1b[0m")).toBe(true);
    expect(isIncompleteCodeMessage("Couldn't log in: That code wasn't accepted.")).toBe(false);
  });
});

describe('code 的格式', () => {
  test('1 到 4096 个字符、没有空白和控制字符的才合格', () => {
    expect(isValidCode('AbCdEfGhIj#KlMnOpQrSt')).toBe(true);
    expect(isValidCode('x'.repeat(4096))).toBe(true);
    expect(isValidCode('')).toBe(false);
    expect(isValidCode('x'.repeat(4097))).toBe(false);
    expect(isValidCode('abc\ndef')).toBe(false);
    expect(isValidCode('abc\rdef')).toBe(false);
    expect(isValidCode('abc def')).toBe(false);
    expect(isValidCode('abc\tdef')).toBe(false);
    expect(isValidCode('abc\x00def')).toBe(false);
    expect(isValidCode('abc\x1bdef')).toBe(false);
    expect(isValidCode('abc\x7fdef')).toBe(false);
    expect(isValidCode('abc\u0085def')).toBe(false);
    expect(isValidCode('abc def')).toBe(false);
  });
});
