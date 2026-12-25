// 后台网页显示授权链接前的检查（manager/src/admin/ui/link-check.js；p2-manager design.md 决策 7「网页」、决策 12；
// 任务 16.1 的"授权链接校验通过才设 href"）。和服务端的 checkSignInLink 用同一批正反例，两边结论必须一致。
import { describe, expect, test } from 'vitest';
import { checkSignInLink } from '../src/agent-ops/link-check.ts';
import { isSignInLink, MAX_LINK_LENGTH } from '../src/admin/ui/link-check.js';
import { MAX_SIGN_IN_URL_LENGTH } from '@deepsea/protocol';
import { LOCAL_CALLBACKS, REMOTE_CALLBACKS, withRedirect } from './link-check-cases.ts';

const GOOD = [
  'https://claude.ai/oauth/authorize?code=true&state=x',
  'https://claude.com/cai/oauth/authorize?x=1',
  'https://claude.ai/oauth/authorize',
  'https://claude.com/oauth/authorize#frag',
  'https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback',
];

const BAD: unknown[] = [
  undefined,
  null,
  42,
  {},
  '',
  `https://claude.ai/oauth/authorize?x=${'a'.repeat(8192)}`,
  'https://user:pass@claude.ai/oauth/authorize?x=1',
  'https://user@claude.ai/oauth/authorize?x=1',
  'https://claude.ai@evil.example.invalid/oauth/authorize',
  'https://claude.ai:8443/oauth/authorize?x=1',
  'https://claude.ai:443/oauth/authorize?x=1',
  'https://CLAUDE.AI/oauth/authorize?x=1',
  'https://Claude.com/oauth/authorize?x=1',
  'HTTPS://claude.ai/oauth/authorize?x=1',
  'https://claude.ai.example.invalid/oauth/authorize?x=1',
  'https://claude.com.example.invalid/cai/oauth/authorize',
  'https://evil.claude.ai/oauth/authorize',
  'https://evil.example.invalid/oauth/authorize',
  'https://claude.ai./oauth/authorize',
  'http://claude.ai/oauth/authorize?x=1',
  'javascript:alert(1)//https://claude.ai/oauth/authorize',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  '//claude.ai/oauth/authorize',
  '/oauth/authorize',
  'https://claude.ai/oauth/authorize/extra',
  'https://claude.ai/oauth/authorizex',
  'https://claude.ai/x/../oauth/authorize',
  'https://claude.ai/%6Fauth/authorize',
  'https://claude.ai//oauth/authorize',
  'https://claude.ai/',
  'https://claude.ai/oauth/authorize?x=1 y',
  'https://claude.ai/oauth/authorize?x=1\n',
  'https://claude.ai/oauth/authorize?x=\x07',
  'https://claude.ai\\@evil.example.invalid/oauth/authorize',
  'https://claude.ai/oauth/authorize?x=é',
  'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback',
  'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%2Fcb',
  'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F%5B%3A%3A1%5D%2Fcb',
  'https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2FLOCALHOST%2Fcb',
  'https://claude.ai/oauth/authorize?redirect_uri=not%20a%20url',
];

describe('网页的授权链接检查', () => {
  test('长度上限和协议里的一致', () => {
    expect(MAX_LINK_LENGTH).toBe(MAX_SIGN_IN_URL_LENGTH);
  });

  test('合格的链接两边都收', () => {
    for (const u of GOOD) {
      expect(isSignInLink(u), u).toBe(true);
      expect(checkSignInLink(u), `服务端 ${u}`).toBe(true);
    }
  });

  test('不合格的（javascript:、data:、相对地址、后缀主机、大写主机、带端口、本机回调等）两边都不收', () => {
    for (const u of BAD) {
      expect(isSignInLink(u), String(u)).toBe(false);
      expect(checkSignInLink(u), `服务端 ${String(u)}`).toBe(false);
    }
  });

  test('回调是本机的各种写法、redirect_uri 出现两次，两边都不收；不是本机的两边都收（第 1 轮审查 B7 前半、C5）', () => {
    const ok = encodeURIComponent('https://platform.claude.com/oauth/code/callback');
    const bad = [...LOCAL_CALLBACKS.map(withRedirect), `https://claude.com/cai/oauth/authorize?redirect_uri=${ok}&redirect_uri=${ok}`];
    for (const u of bad) {
      expect(isSignInLink(u), u).toBe(false);
      expect(checkSignInLink(u), `服务端 ${u}`).toBe(false);
    }
    for (const u of REMOTE_CALLBACKS.map(withRedirect)) {
      expect(isSignInLink(u), u).toBe(true);
      expect(checkSignInLink(u), `服务端 ${u}`).toBe(true);
    }
  });

  test('正好上限长度的合格链接收，多一个字符不收', () => {
    const base = 'https://claude.ai/oauth/authorize?x=';
    const exact = base + 'a'.repeat(MAX_LINK_LENGTH - base.length);
    expect(isSignInLink(exact)).toBe(true);
    expect(isSignInLink(`${exact}a`)).toBe(false);
  });
});
