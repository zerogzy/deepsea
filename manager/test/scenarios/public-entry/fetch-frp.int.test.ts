// 场景测试：public-entry / frpc 是固定版本并经过校验（下载脚本的三个场景，加两条补充）。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「frpc 是固定版本并经过校验」；
//       design.md 决策 7「frpc 从哪来」；tasks.md 13.2。
//
// 集成层，全部注入，不联网：
// - 压缩包由测试自己用 Windows 自带的 tar.exe（参数数组）做，成员路径照真实发布包的形状；
// - download：假下载函数，把测试的压缩包复制到 dest，或者抛错模拟下载失败，并记下调用；
// - expected：测试压缩包和其中文件的 SHA-256；dest：makeTempDir 里还不存在的子目录。
// 「启用时 frpc 不在或被换过」在第 15 组测（要起管理端、看状态和告警），本文件不写。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';
import type { FrpFile } from '../../../src/frp/binary.ts';
import { fetchFrp, parseFetchFrpArgs } from '../../../../scripts/lib/fetch-frp.ts';
import type { FetchFrpOptions } from '../../../../scripts/lib/fetch-frp.ts';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const FETCH_FRP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'fetch-frp.ts');
const TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const ZIP_URL = 'https://example.invalid/frp_0.72.1_windows_amd64.zip';
const CHILD_DEADLINE_MS = 20_000;

const PREFIX = 'frp_0.72.1_windows_amd64';
const CONTENTS: Record<string, Buffer> = {
  'frpc.exe': Buffer.from('deepsea-test 假的 frpc.exe\n'),
  'frps.exe': Buffer.from('deepsea-test 假的 frps.exe\n'),
  LICENSE: Buffer.from('deepsea-test 假的 LICENSE（Apache-2.0）\n'),
};
const NAMES = Object.keys(CONTENTS).sort();

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 和 CONTENTS 对得上的 expected.files。 */
function goodFiles(): FrpFile[] {
  return Object.entries(CONTENTS).map(([name, data]) => ({ member: `${PREFIX}/${name}`, name, sha256: sha256(data) }));
}

/** 在 workDir 里用 tar.exe 做 zip，成员是 PREFIX/<名字>，返回 zip 路径和它的 SHA-256。 */
function makeZip(workDir: string, label: string, contents: Record<string, Buffer>): { zip: string; sha256: string } {
  const srcDir = path.join(workDir, `src-${label}`);
  mkdirSync(path.join(srcDir, PREFIX), { recursive: true });
  for (const [name, data] of Object.entries(contents)) writeFileSync(path.join(srcDir, PREFIX, name), data);
  const zip = path.join(workDir, `${label}.zip`);
  execFileSync(TAR, ['-a', '-c', '-f', zip, '-C', srcDir, ...Object.keys(contents).map((n) => `${PREFIX}/${n}`)], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return { zip, sha256: sha256(readFileSync(zip)) };
}

interface FakeDownload {
  download: FetchFrpOptions['download'];
  calls: { url: string; dest: string }[];
}

/** 把 source 复制到 dest；source 为 Error 时抛它（模拟下载失败）。 */
function fakeDownload(source: string | Error): FakeDownload {
  const calls: { url: string; dest: string }[] = [];
  return {
    calls,
    download: async (url, dest) => {
      calls.push({ url, dest });
      if (source instanceof Error) throw source;
      copyFileSync(source, dest);
    },
  };
}

/** dest 下的文件名（dest 不存在时为空）。 */
function listDest(dest: string): string[] {
  return existsSync(dest) ? readdirSync(dest).sort() : [];
}

let work: string;
let dest: string;
let good: { zip: string; sha256: string };
let lines: string[];

beforeEach(() => {
  work = makeTempDir('fetch-frp');
  dest = path.join(work, 'vendor', 'frp');
  good = makeZip(work, 'good', CONTENTS);
  lines = [];
});

function options(over: Partial<FetchFrpOptions> & Pick<FetchFrpOptions, 'download'>): FetchFrpOptions {
  return {
    dest,
    url: ZIP_URL,
    expected: { zip: good.sha256, files: goodFiles() },
    platform: 'win32',
    env: {},
    log: (line) => lines.push(line),
    ...over,
  };
}

describe('public-entry / frpc 是固定版本并经过校验', () => {
  test('public-entry / frpc 是固定版本并经过校验 / 下载的压缩包哈希不对', async () => {
    // 下载拿到的是另一个压缩包（内容不同），和写死的 SHA-256 对不上。
    const other = makeZip(work, 'other', { ...CONTENTS, 'frpc.exe': Buffer.from('deepsea-test 被换掉的 frpc.exe\n') });
    expect(other.sha256).not.toBe(good.sha256);
    const fake = fakeDownload(other.zip);

    const code = await fetchFrp(options({ download: fake.download }));

    expect(code).not.toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe(ZIP_URL);
    expect(lines.join('\n')).toContain('压缩包校验失败');
    expect(existsSync(path.join(dest, 'frpc.exe'))).toBe(false);
    expect(listDest(dest)).toEqual([]);
  });

  test('public-entry / frpc 是固定版本并经过校验 / 已经装好', async () => {
    mkdirSync(dest, { recursive: true });
    for (const [name, data] of Object.entries(CONTENTS)) writeFileSync(path.join(dest, name), data);
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download }));

    expect(code).toBe(0);
    expect(fake.calls).toEqual([]);
    for (const [name, data] of Object.entries(CONTENTS)) expect(readFileSync(path.join(dest, name))).toEqual(data);
  });

  test('已经装好的 frpc.exe 被换过时重新下载并换回正确的（"已经装好"的反例）', async () => {
    mkdirSync(dest, { recursive: true });
    for (const [name, data] of Object.entries(CONTENTS)) writeFileSync(path.join(dest, name), data);
    writeFileSync(path.join(dest, 'frpc.exe'), 'deepsea-test 被换过的 frpc.exe\n');
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download }));

    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(readFileSync(path.join(dest, 'frpc.exe'))).toEqual(CONTENTS['frpc.exe']);
  });

  test('public-entry / frpc 是固定版本并经过校验 / 装依赖时下载失败不挡住安装', async () => {
    const fake = fakeDownload(new Error('deepsea-test 模拟的下载失败'));

    const code = await fetchFrp(options({ download: fake.download, bestEffort: true }));

    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(dest, 'frpc.exe'))).toBe(false);
  });

  test('不带 --best-effort 时下载失败以非 0 退出（"装依赖时下载失败不挡住安装"的对照）', async () => {
    const fake = fakeDownload(new Error('deepsea-test 模拟的下载失败'));

    const code = await fetchFrp(options({ download: fake.download }));

    expect(code).toBe(1);
    expect(fake.calls).toHaveLength(1);
    expect(existsSync(path.join(dest, 'frpc.exe'))).toBe(false);
  });

  test('压缩包哈希对但解出的 frpc.exe 和写死的值不同：退出 1，安装位置里什么都没有', async () => {
    const files = goodFiles().map((f) => (f.name === 'frpc.exe' ? { ...f, sha256: sha256(Buffer.from('别的内容')) } : f));
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download, expected: { zip: good.sha256, files } }));

    expect(code).toBe(1);
    expect(fake.calls).toHaveLength(1);
    expect(existsSync(path.join(dest, 'frpc.exe'))).toBe(false);
    expect(listDest(dest)).toEqual([]);
  });

  test('压缩包和解出的文件都对上：安装位置里正好是这几个文件，内容和压缩包里的一样', async () => {
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download }));

    expect(code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(listDest(dest)).toEqual(NAMES);
    for (const [name, data] of Object.entries(CONTENTS)) expect(readFileSync(path.join(dest, name))).toEqual(data);
  });

  test('DEEPSEA_SKIP_FRP=1 时退出 0，不下载', async () => {
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download, env: { DEEPSEA_SKIP_FRP: '1' } }));

    expect(code).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(listDest(dest)).toEqual([]);
  });

  test('不是 Windows 时退出 0，不下载', async () => {
    const fake = fakeDownload(good.zip);

    const code = await fetchFrp(options({ download: fake.download, platform: 'linux' }));

    expect(code).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(listDest(dest)).toEqual([]);
  });
});

describe('fetch-frp 的命令行参数', () => {
  test('parseFetchFrpArgs 只认一个 --best-effort', () => {
    expect(parseFetchFrpArgs(['--best-effort'])).toEqual({ bestEffort: true });
    expect(parseFetchFrpArgs([])).toEqual({ bestEffort: false });
    expect(parseFetchFrpArgs(['--x'])).toBeUndefined();
    expect(parseFetchFrpArgs(['--best-effort', '--best-effort'])).toBeUndefined();
    expect(parseFetchFrpArgs(['--best-effort', 'extra'])).toBeUndefined();
  });

  /** 跑 node scripts/fetch-frp.ts <args>，返回退出码。带 DEEPSEA_SKIP_FRP=1：即使参数检查漏了也不会联网。 */
  async function runCli(args: string[]): Promise<{ code: number | null; stderr: string }> {
    const child: ChildProcess = spawnTracked(process.execPath, [FETCH_FRP_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, DEEPSEA_SKIP_FRP: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`fetch-frp 在 ${CHILD_DEADLINE_MS} 毫秒内没有退出`));
      }, CHILD_DEADLINE_MS);
      child.once('exit', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    return { code, stderr };
  }

  test('不认识的参数以 2 退出', async () => {
    for (const args of [['--bogus'], ['--best-effort', '--best-effort'], ['--best-effort', 'extra']]) {
      const { code, stderr } = await runCli(args);
      expect({ args, code }).toEqual({ args, code: 2 });
      expect(stderr).toContain('usage');
    }
  }, 60_000);
});
