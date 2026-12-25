// 集成测试（scrypt 和生成证书每次 100 毫秒以上，不放单元层）：数据目录的 init 和 serve 启动时的证书检查（p2-manager 任务 4.5，design.md 决策 2）。
import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import {
  AGENT_ENTRY_CERT_FILE,
  AGENT_ENTRY_KEY_FILE,
  CA_CERT_FILE,
  CA_KEY_FILE,
  CLIENT_ENTRY_CERT_FILE,
  DB_FILE,
  ensureEntryCerts,
  initDataDir,
  InitError,
} from '../src/data-dir.ts';
import type { InitOptions, RunCommand } from '../src/data-dir.ts';
import { DEFAULT_SETTINGS, resolveSettings } from '../src/settings.ts';
import { openStore } from '../src/store/index.ts';

const PASSWORD = 'deepsea-test-unit-pass';

/** 一个还不存在的数据目录（放在 makeTempDir 下面一层：makeTempDir 自己会写 pid 文件）。 */
function freshDir(): string {
  return path.join(makeTempDir('datadir'), 'data');
}

function opts(dataDir: string, more: Partial<InitOptions> = {}): InitOptions {
  return { dataDir, username: 'admin', password: PASSWORD, skipAcl: true, ...more };
}

/** 目录下每个文件（递归）的内容和修改时间。 */
function snapshot(dir: string): Record<string, { content: string; mtimeMs: number }> {
  const out: Record<string, { content: string; mtimeMs: number }> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = { content: readFileSync(p).toString('base64'), mtimeMs: statSync(p).mtimeMs };
    }
  };
  walk(dir);
  return out;
}

function sans(certPem: string): string[] {
  return (new X509Certificate(certPem).subjectAltName ?? '').split(', ').sort();
}

describe('init', () => {
  test('写出数据库、CA 和两张入口证书；管理员只存了 scrypt 哈希', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    for (const f of [DB_FILE, CA_CERT_FILE, CA_KEY_FILE, AGENT_ENTRY_CERT_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_CERT_FILE]) {
      expect(existsSync(path.join(dir, f)), f).toBe(true);
    }
    // 没有留下临时文件和 -wal、-shm
    expect(readdirSync(dir).filter((f) => f.includes('.tmp-') || f.endsWith('-wal') || f.endsWith('-shm'))).toEqual([]);
    const store = openStore(path.join(dir, DB_FILE));
    try {
      expect(store.admins.byUsername('admin')!.passwordHash).toMatch(/^scrypt\$15\$8\$1\$/);
      expect(resolveSettings(store.settings.all())).toEqual(DEFAULT_SETTINGS);
    } finally {
      store.close();
    }
    for (const f of Object.keys(snapshot(dir))) expect(readFileSync(path.join(dir, f)).includes(PASSWORD), f).toBe(false);
  });

  // 统一审查 F2：迁移给已有库补的 any 不能落到新建的库上，init 新建的库里写的是 vm-network
  test('新建的数据目录里 agentEntry.allowFrom 写的是 vm-network', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const store = openStore(path.join(dir, DB_FILE));
    try {
      expect(store.settings.all()['agentEntry.allowFrom']).toBe('vm-network');
    } finally {
      store.close();
    }
  });

  test('已初始化的目录：抛退出码 2，所有文件的内容和修改时间不变', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const before = snapshot(dir);
    await expect(initDataDir(opts(dir, { password: 'deepsea-test-other-pass' }))).rejects.toMatchObject({ name: 'InitError', exitCode: 2 });
    expect(snapshot(dir)).toEqual(before);
  });

  test.each([
    ['密码 7 个字符', { password: 'deepsea' }],
    ['密码 129 个字符', { password: 'x'.repeat(129) }],
    ['用户名 2 个字符', { username: 'ab' }],
    ['用户名带空格', { username: 'a b c' }],
    ['不合规的设置', { settings: { 'audit.retentionDays': 0 } }],
  ] as const)('%s：退出码 2，没有建目录', async (_name, more) => {
    const dir = freshDir();
    const err = await initDataDir(opts(dir, more as Partial<InitOptions>)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InitError);
    expect((err as InitError).exitCode).toBe(2);
    expect(existsSync(dir)).toBe(false);
  });

  test('密码按码点数：8 个汉字可以', async () => {
    await initDataDir(opts(freshDir(), { password: '一二三四五六七八' }));
  });

  test.each([CA_KEY_FILE, CA_CERT_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_CERT_FILE, DB_FILE])(
    '写完 %s 之后失败：这次写的文件全删掉，目录是这次建的也删掉',
    async (failAt) => {
      const dir = freshDir();
      await expect(
        initDataDir(
          opts(dir, {
            afterFile: (f) => {
              if (f === failAt) throw new Error('deepsea-test-injected');
            },
          }),
        ),
      ).rejects.toThrow('deepsea-test-injected');
      expect(existsSync(dir)).toBe(false);
    },
  );

  test('目录已存在（里面有别的文件）时中途失败：只删这次写的，别的文件和目录留着', async () => {
    const dir = freshDir();
    mkdirSync(dir);
    const other = path.join(dir, 'keep-me.txt');
    (await import('node:fs')).writeFileSync(other, 'x');
    await expect(
      initDataDir(
        opts(dir, {
          afterFile: (f) => {
            if (f === AGENT_ENTRY_KEY_FILE) throw new Error('deepsea-test-injected');
          },
        }),
      ),
    ).rejects.toThrow('deepsea-test-injected');
    expect(readdirSync(dir)).toEqual(['keep-me.txt']);
  });
});

describe('Windows 上的 icacls', () => {
  const recorder = (code: number | null) => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const run: RunCommand = async (command, args) => {
      calls.push({ command, args: [...args] });
      return { code };
    };
    return { calls, run };
  };

  test('以参数数组调用：用户名里的空格、&、" 原样作为一个参数', async () => {
    const dir = freshDir();
    const { calls, run } = recorder(0);
    const principal = 'DEEPSEA-DOM\\deepsea test & "x"';
    await initDataDir(opts(dir, { skipAcl: false, platform: 'win32', runCommand: run, aclPrincipal: principal }));
    expect(calls).toEqual([{ command: 'icacls', args: [path.resolve(dir), '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`] }]);
  });

  test('icacls 失败：init 失败，不留任何文件', async () => {
    const dir = freshDir();
    const { run } = recorder(5);
    await expect(initDataDir(opts(dir, { skipAcl: false, platform: 'win32', runCommand: run, aclPrincipal: 'D\\u' }))).rejects.toMatchObject({
      name: 'InitError',
    });
    expect(existsSync(dir)).toBe(false);
  });

  test('--skip-acl 只跳过 icacls；不是 Windows 时也不调', async () => {
    const a = recorder(0);
    await initDataDir(opts(freshDir(), { skipAcl: true, platform: 'win32', runCommand: a.run, aclPrincipal: 'D\\u' }));
    const b = recorder(0);
    await initDataDir(opts(freshDir(), { skipAcl: false, platform: 'linux', runCommand: b.run, aclPrincipal: 'D\\u' }));
    expect([a.calls.length, b.calls.length]).toEqual([0, 0]);
  });
});

describe('serve 启动时的证书检查', () => {
  test('SAN 和设置一致、离过期还远：不重签，文件不变', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const before = snapshot(dir);
    const r = await ensureEntryCerts(dir, resolveSettings({}));
    expect(r.reissued).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
  });

  test('使用端入口的主机名改了：只重签使用端入口的证书，SAN 带新主机名，CA 不变、仍由它签发', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const ca = readFileSync(path.join(dir, CA_CERT_FILE), 'utf8');
    const caKey = readFileSync(path.join(dir, CA_KEY_FILE), 'utf8');
    const agentCert = readFileSync(path.join(dir, AGENT_ENTRY_CERT_FILE), 'utf8');
    const r = await ensureEntryCerts(dir, resolveSettings({ 'clientEntry.hostnames': ['deepsea.example.invalid'] }));
    expect(r.reissued).toEqual([CLIENT_ENTRY_CERT_FILE]);
    expect(readFileSync(path.join(dir, CA_CERT_FILE), 'utf8')).toBe(ca);
    expect(readFileSync(path.join(dir, CA_KEY_FILE), 'utf8')).toBe(caKey);
    expect(readFileSync(path.join(dir, AGENT_ENTRY_CERT_FILE), 'utf8')).toBe(agentCert);
    const cert = readFileSync(path.join(dir, CLIENT_ENTRY_CERT_FILE), 'utf8');
    expect(cert).toBe(r.clientEntry.cert);
    expect(sans(cert)).toEqual(['DNS:deepsea.example.invalid', 'DNS:localhost', 'IP Address:127.0.0.1']);
    expect(new X509Certificate(cert).verify(new X509Certificate(ca).publicKey)).toBe(true);
    // 再检查一次就不再重签
    expect((await ensureEntryCerts(dir, resolveSettings({ 'clientEntry.hostnames': ['deepsea.example.invalid'] }))).reissued).toEqual([]);
  });

  test('中转端入口的其他主机名改了：重签中转端入口的证书，仍带 deepsea-manager', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const r = await ensureEntryCerts(dir, resolveSettings({ 'agentEntry.extraHostnames': ['localhost'] }));
    expect(r.reissued).toEqual([AGENT_ENTRY_CERT_FILE]);
    expect(sans(r.agentEntry.cert)).toEqual(['DNS:deepsea-manager', 'DNS:localhost']);
  });

  test('30 天内过期：重签；31 天以上不重签', async () => {
    const dir = freshDir();
    await initDataDir(opts(dir));
    const notAfter = Date.parse(new X509Certificate(readFileSync(path.join(dir, AGENT_ENTRY_CERT_FILE), 'utf8')).validTo);
    const DAY = 24 * 60 * 60 * 1000;
    expect((await ensureEntryCerts(dir, resolveSettings({}), () => notAfter - 31 * DAY)).reissued).toEqual([]);
    const r = await ensureEntryCerts(dir, resolveSettings({}), () => notAfter - 29 * DAY);
    expect(r.reissued.sort()).toEqual([AGENT_ENTRY_CERT_FILE, CLIENT_ENTRY_CERT_FILE].sort());
  });

  test('入口证书不是这个 CA 签发的：重签', async () => {
    const dir = freshDir();
    const other = freshDir();
    await initDataDir(opts(dir));
    await initDataDir(opts(other));
    (await import('node:fs')).copyFileSync(path.join(other, AGENT_ENTRY_CERT_FILE), path.join(dir, AGENT_ENTRY_CERT_FILE));
    expect((await ensureEntryCerts(dir, resolveSettings({}))).reissued).toEqual([AGENT_ENTRY_CERT_FILE]);
  });
});
