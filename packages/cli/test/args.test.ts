// 命令行参数和连接配置。token 都是假的。
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../test-kit/src/index.ts';
import { UsageError, parseCliArgs, resolveConnection } from '../src/args.ts';

const FAKE_TOKEN = 'fake-cli-token-1234567890';
const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

function usage(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as Error).message;
  }
  throw new Error('没有抛错');
}

describe('parseCliArgs', () => {
  test('三个子命令', () => {
    expect(parseCliArgs(['chat']).command).toEqual({ kind: 'chat' });
    expect(parseCliArgs(['chat', '--session', 's1', '--cwd', '/w', '--model', 'm']).command).toEqual({
      kind: 'chat',
      session: 's1',
      cwd: '/w',
      model: 'm',
    });
    expect(parseCliArgs(['sessions', '--url', 'wss://h/client']).url).toBe('wss://h/client');
    expect(parseCliArgs(['exec', '--', 'uname', '-a']).command).toEqual({ kind: 'exec', command: 'uname -a' });
    expect(parseCliArgs(['exec', '--ca', 'c.crt', '--', 'ls', '--url']).command).toEqual({ kind: 'exec', command: 'ls --url' });
  });

  test('没有从命令行传 token 的选项；错误信息不回显参数值', () => {
    const msg = usage(() => parseCliArgs(['chat', '--token', FAKE_TOKEN]));
    expect(msg).not.toContain(FAKE_TOKEN);
    expect(usage(() => parseCliArgs(['chat', `--token=${FAKE_TOKEN}`]))).not.toContain(FAKE_TOKEN);
  });

  test('参数错误', () => {
    usage(() => parseCliArgs([]));
    usage(() => parseCliArgs(['nope']));
    usage(() => parseCliArgs(['exec']));
    usage(() => parseCliArgs(['exec', 'ls']));
    usage(() => parseCliArgs(['exec', '--']));
    usage(() => parseCliArgs(['sessions', 'extra']));
    usage(() => parseCliArgs(['sessions', '--session', 's']));
    usage(() => parseCliArgs(['chat', 'extra']));
    usage(() => parseCliArgs(['chat', '--insecure']));
  });
});

describe('parseCliArgs：chat 的 P1a 参数（p1a design.md 决策 10）', () => {
  test('--resume、--permission-mode、--effort', () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(
      parseCliArgs(['chat', '--resume', id, '--cwd', '/w', '--permission-mode', 'default', '--effort', 'low']).command,
    ).toEqual({ kind: 'chat', resume: id, cwd: '/w', permissionMode: 'default', effort: 'low' });
    for (const m of ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']) {
      expect(parseCliArgs(['chat', '--permission-mode', m]).command).toEqual({ kind: 'chat', permissionMode: m });
    }
    for (const e of ['low', 'medium', 'high', 'xhigh', 'max']) {
      expect(parseCliArgs(['chat', '--effort', e]).command).toEqual({ kind: 'chat', effort: e });
    }
  });

  test('非法的权限模式和 effort 报参数错误，不回显取值', () => {
    expect(usage(() => parseCliArgs(['chat', '--permission-mode', 'moor-bogus-mode']))).not.toContain('moor-bogus-mode');
    expect(usage(() => parseCliArgs(['chat', '--effort', 'moor-bogus-level']))).not.toContain('moor-bogus-level');
    usage(() => parseCliArgs(['chat', '--permission-mode', 'Default']));
    usage(() => parseCliArgs(['chat', '--effort', 'extreme']));
  });

  test('--session 和 --resume 不能同时用；这几个参数只给 chat', () => {
    usage(() => parseCliArgs(['chat', '--session', 's1', '--resume', '0f8fad5b-d9cb-469f-a165-70867728950e']));
    usage(() => parseCliArgs(['sessions', '--resume', 'x']));
    usage(() => parseCliArgs(['sessions', '--permission-mode', 'default']));
    usage(() => parseCliArgs(['exec', '--effort', 'low', '--', 'ls']));
  });
});

describe('resolveConnection', () => {
  function files() {
    const dir = makeTempDir('cliargs');
    writeFileSync(path.join(dir, 'ca.crt'), PEM);
    writeFileSync(path.join(dir, 'token'), `${FAKE_TOKEN}\n`);
    return dir;
  }

  test('token 来自 MOOR_TOKEN 或 --token-file（文件优先）；地址和 CA 来自参数或环境变量', () => {
    const dir = files();
    const env = { MOOR_URL: 'wss://h:1/client', MOOR_CA: path.join(dir, 'ca.crt'), MOOR_TOKEN: 'env-token' };
    expect(resolveConnection(parseCliArgs(['sessions']), env)).toEqual({ url: 'wss://h:1/client', ca: PEM, token: 'env-token' });
    const args = parseCliArgs(['sessions', '--token-file', path.join(dir, 'token'), '--url', 'wss://x:2/client']);
    expect(resolveConnection(args, env)).toEqual({ url: 'wss://x:2/client', ca: PEM, token: FAKE_TOKEN });
  });

  test('缺 token：先于其他检查报出', () => {
    expect(usage(() => resolveConnection(parseCliArgs(['sessions']), {}))).toMatch(/^missing token/);
    expect(usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: '  ' }))).toMatch(/^missing token/);
  });

  test('token 文件读不出来、为空、含空白：报错且不带内容', () => {
    const dir = files();
    const env = { MOOR_URL: 'wss://h/client', MOOR_CA: path.join(dir, 'ca.crt') };
    usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'missing')]), env));
    writeFileSync(path.join(dir, 'empty'), '\n');
    expect(usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'empty')]), env))).toMatch(/^missing token/);
    writeFileSync(path.join(dir, 'two'), `${FAKE_TOKEN} other`);
    expect(usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'two')]), env))).not.toContain(FAKE_TOKEN);
  });

  test('地址必须是 wss；缺地址或 CA 报错', () => {
    const dir = files();
    const ca = path.join(dir, 'ca.crt');
    usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: FAKE_TOKEN, MOOR_CA: ca }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: FAKE_TOKEN, MOOR_URL: 'ws://h/client', MOOR_CA: ca }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: FAKE_TOKEN, MOOR_URL: 'wss://h/client' }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: FAKE_TOKEN, MOOR_URL: 'wss://h/client', MOOR_CA: path.join(dir, 'nope') }));
  });

  test('CA 文件为空或不是 PEM 证书：报错（Node 遇到空的 ca 会退回系统根证书）', () => {
    const dir = files();
    for (const content of ['', '\n', 'not a cert']) {
      writeFileSync(path.join(dir, 'bad.crt'), content);
      usage(() => resolveConnection(parseCliArgs(['sessions']), { MOOR_TOKEN: FAKE_TOKEN, MOOR_URL: 'wss://h/client', MOOR_CA: path.join(dir, 'bad.crt') }));
    }
  });
});
