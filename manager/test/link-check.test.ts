// 管理端对授权链接的兜底检查（p2-manager design.md 决策 12；tasks 11.6、11.1 第 3 项）。
import { describe, expect, test } from 'vitest';
import { checkSignInLink } from '../src/agent-ops/link-check.ts';
import { LOCAL_CALLBACKS, REMOTE_CALLBACKS, withRedirect } from './link-check-cases.ts';

describe('合格的', () => {
  test('两个主机、两种路径，带查询或片段，回调不是本机', () => {
    for (const u of [
      'https://claude.ai/oauth/authorize?code=true&state=x',
      'https://claude.com/cai/oauth/authorize?x=1',
      'https://claude.ai/oauth/authorize',
      'https://claude.com/oauth/authorize#frag',
      'https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback',
    ]) {
      expect(checkSignInLink(u), u).toBe(true);
    }
  });
});

describe('不合格的', () => {
  test('不是字符串、空、太长', () => {
    expect(checkSignInLink(undefined)).toBe(false);
    expect(checkSignInLink(42)).toBe(false);
    expect(checkSignInLink('')).toBe(false);
    expect(checkSignInLink(`https://claude.ai/oauth/authorize?x=${'a'.repeat(8192)}`)).toBe(false);
  });

  test('带用户名密码', () => {
    expect(checkSignInLink('https://user:pass@claude.ai/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('https://user@claude.ai/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('https://claude.ai@evil.example.invalid/oauth/authorize')).toBe(false);
  });

  test('非默认端口；显式写 443 也不收', () => {
    expect(checkSignInLink('https://claude.ai:8443/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('https://claude.ai:443/oauth/authorize?x=1')).toBe(false);
  });

  test('主机名大小写不同', () => {
    expect(checkSignInLink('https://CLAUDE.AI/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('https://Claude.com/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('HTTPS://claude.ai/oauth/authorize?x=1')).toBe(false);
  });

  test('后缀、子域名、别的主机', () => {
    for (const u of [
      'https://claude.ai.example.invalid/oauth/authorize?x=1',
      'https://claude.com.example.invalid/cai/oauth/authorize',
      'https://evil.claude.ai/oauth/authorize',
      'https://evil.example.invalid/oauth/authorize',
      'https://claude.ai./oauth/authorize',
    ]) {
      expect(checkSignInLink(u), u).toBe(false);
    }
  });

  test('协议不对', () => {
    expect(checkSignInLink('http://claude.ai/oauth/authorize?x=1')).toBe(false);
    expect(checkSignInLink('javascript:alert(1)//https://claude.ai/oauth/authorize')).toBe(false);
  });

  test('路径不对，或要规范化才相等', () => {
    for (const u of [
      'https://claude.ai/oauth/authorize/extra',
      'https://claude.ai/oauth/authorizex',
      'https://claude.ai/x/../oauth/authorize',
      'https://claude.ai/%6Fauth/authorize',
      'https://claude.ai//oauth/authorize',
      'https://claude.ai/',
    ]) {
      expect(checkSignInLink(u), u).toBe(false);
    }
  });

  test('有空白、控制字符、反斜杠、非 ASCII', () => {
    for (const u of [
      'https://claude.ai/oauth/authorize?x=1 y',
      'https://claude.ai/oauth/authorize?x=1\n',
      'https://claude.ai/oauth/authorize?x=\x07',
      'https://claude.ai\\@evil.example.invalid/oauth/authorize',
      'https://claude.ai/oauth/authorize?x=é',
    ]) {
      expect(checkSignInLink(u), JSON.stringify(u)).toBe(false);
    }
  });

  test('回调是本机，或解析不了', () => {
    for (const cb of ['http://localhost:54545/callback', 'http://LocalHost/cb', 'http://127.0.0.1/cb', 'http://[::1]/cb', 'nope']) {
      expect(checkSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${encodeURIComponent(cb)}`), cb).toBe(false);
    }
  });

  // 第 1 轮审查 B7 前半、C5：按解析出的地址判断本机；redirect_uri 只能出现一次
  test.each(LOCAL_CALLBACKS)('回调 %s 算本机，不收', (cb) => {
    expect(checkSignInLink(withRedirect(cb)), cb).toBe(false);
  });

  test('redirect_uri 出现两次不收（哪怕两个都不是本机）', () => {
    const ok = encodeURIComponent('https://platform.claude.com/oauth/code/callback');
    expect(checkSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${ok}&redirect_uri=${ok}`)).toBe(false);
    expect(checkSignInLink(`https://claude.com/cai/oauth/authorize?redirect_uri=${ok}&redirect_uri=${encodeURIComponent('http://localhost/cb')}`)).toBe(false);
  });
});

describe('回调不是本机的照收（第 1 轮审查 B7 前半、C5 的反例）', () => {
  test.each(REMOTE_CALLBACKS)('回调 %s 收', (cb) => {
    expect(checkSignInLink(withRedirect(cb)), cb).toBe(true);
  });
});
