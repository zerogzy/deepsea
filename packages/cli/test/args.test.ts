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

describe('parseCliArgs：文件和流式执行的子命令（p1b design.md 决策 14）', () => {
  test('upload、download、ls、exec --stream', () => {
    expect(parseCliArgs(['upload', 'a.txt', '/r/a.txt']).command).toEqual({ kind: 'upload', local: 'a.txt', remote: '/r/a.txt', overwrite: false });
    expect(parseCliArgs(['upload', '--overwrite', 'a.txt', '/r/a.txt']).command).toMatchObject({ overwrite: true });
    expect(parseCliArgs(['download', '/r/x/report.txt', 'out.txt']).command).toEqual({
      kind: 'download',
      remote: '/r/x/report.txt',
      local: 'out.txt',
      overwrite: false,
    });
    expect(parseCliArgs(['download', '--overwrite', '/r/x/report.txt']).command).toEqual({
      kind: 'download',
      remote: '/r/x/report.txt',
      local: 'report.txt',
      overwrite: true,
    });
    // 远端相对路径、没有 "/"：整个就是名字
    expect(parseCliArgs(['download', 'notes.md']).command).toMatchObject({ local: 'notes.md' });
    expect(parseCliArgs(['ls', '/r']).command).toEqual({ kind: 'ls', path: '/r' });
    expect(parseCliArgs(['exec', '--stream', '--', 'echo', 'a']).command).toEqual({ kind: 'exec', command: 'echo a', stream: true });
  });

  test('远端名字不能用作本地文件名、又没给本地路径：参数错误，不打印用法，不回显名字；给了本地路径就不查', () => {
    for (const remote of ['/tmp/x/aux.txt', '/tmp/x/con', '/tmp/x/a:b', '/tmp/x/x.', '/tmp/x/x ', '/tmp/x/', '/tmp/..', '/tmp/x/a\\b', '/tmp/x/a\u0001b']) {
      let err: unknown;
      try {
        parseCliArgs(['download', remote]);
      } catch (e) {
        err = e;
      }
      expect(err, remote).toBeInstanceOf(UsageError);
      expect((err as UsageError).message).toBe('remote name cannot be used as a local file name; give a local path');
      expect((err as UsageError).showUsage).toBe(false);
    }
    expect(parseCliArgs(['download', '/tmp/x/aux.txt', 'local.txt']).command).toMatchObject({ local: 'local.txt' });
  });

  test('缺参数、多余参数、选项用错子命令：参数错误，打印用法', () => {
    const cases = [
      ['upload'],
      ['upload', 'a'],
      ['upload', 'a', 'b', 'c'],
      ['download'],
      ['download', 'a', 'b', 'c'],
      ['ls'],
      ['ls', 'a', 'b'],
      ['exec', '--stream'],
      ['exec', '--stream', 'ls'],
      ['ls', '--overwrite', '/r'],
      ['exec', '--overwrite', '--', 'ls'],
      ['upload', '--stream', 'a', 'b'],
      ['sessions', '--stream'],
      ['download', '--session', 's', '/r/a'],
    ];
    for (const argv of cases) {
      let err: unknown;
      try {
        parseCliArgs(argv);
      } catch (e) {
        err = e;
      }
      expect(err, argv.join(' ')).toBeInstanceOf(UsageError);
      expect((err as UsageError).showUsage, argv.join(' ')).toBe(true);
    }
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
    expect(usage(() => parseCliArgs(['chat', '--permission-mode', 'deepsea-bogus-mode']))).not.toContain('deepsea-bogus-mode');
    expect(usage(() => parseCliArgs(['chat', '--effort', 'deepsea-bogus-level']))).not.toContain('deepsea-bogus-level');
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

  test('token 来自 DEEPSEA_TOKEN 或 --token-file（文件优先）；地址和 CA 来自参数或环境变量', () => {
    const dir = files();
    const env = { DEEPSEA_URL: 'wss://h:1/client', DEEPSEA_CA: path.join(dir, 'ca.crt'), DEEPSEA_TOKEN: 'env-token' };
    expect(resolveConnection(parseCliArgs(['sessions']), env)).toEqual({ url: 'wss://h:1/client', ca: PEM, token: 'env-token' });
    const args = parseCliArgs(['sessions', '--token-file', path.join(dir, 'token'), '--url', 'wss://x:2/client']);
    expect(resolveConnection(args, env)).toEqual({ url: 'wss://x:2/client', ca: PEM, token: FAKE_TOKEN });
  });

  test('缺 token：先于其他检查报出', () => {
    expect(usage(() => resolveConnection(parseCliArgs(['sessions']), {}))).toMatch(/^missing token/);
    expect(usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: '  ' }))).toMatch(/^missing token/);
  });

  test('token 文件读不出来、为空、含空白：报错且不带内容', () => {
    const dir = files();
    const env = { DEEPSEA_URL: 'wss://h/client', DEEPSEA_CA: path.join(dir, 'ca.crt') };
    usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'missing')]), env));
    writeFileSync(path.join(dir, 'empty'), '\n');
    expect(usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'empty')]), env))).toMatch(/^missing token/);
    writeFileSync(path.join(dir, 'two'), `${FAKE_TOKEN} other`);
    expect(usage(() => resolveConnection(parseCliArgs(['sessions', '--token-file', path.join(dir, 'two')]), env))).not.toContain(FAKE_TOKEN);
  });

  test('地址必须是 wss；缺地址或 CA 报错', () => {
    const dir = files();
    const ca = path.join(dir, 'ca.crt');
    usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: FAKE_TOKEN, DEEPSEA_CA: ca }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: FAKE_TOKEN, DEEPSEA_URL: 'ws://h/client', DEEPSEA_CA: ca }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: FAKE_TOKEN, DEEPSEA_URL: 'wss://h/client' }));
    usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: FAKE_TOKEN, DEEPSEA_URL: 'wss://h/client', DEEPSEA_CA: path.join(dir, 'nope') }));
  });

  test('CA 文件为空或不是 PEM 证书：报错（Node 遇到空的 ca 会退回系统根证书）', () => {
    const dir = files();
    for (const content of ['', '\n', 'not a cert']) {
      writeFileSync(path.join(dir, 'bad.crt'), content);
      usage(() => resolveConnection(parseCliArgs(['sessions']), { DEEPSEA_TOKEN: FAKE_TOKEN, DEEPSEA_URL: 'wss://h/client', DEEPSEA_CA: path.join(dir, 'bad.crt') }));
    }
  });
});
