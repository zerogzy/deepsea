// 场景测试（单元层）：client-package「连接文件的格式」里打包脚本的部分（p3b-vm-access design.md 决策 11，tasks.md 18.2）：
// client/scripts/dist-args.mts 的 parseDistArgs、builderArgs，和 `node client/scripts/dist.mts --connection <不合规的文件>`
// 以非 0 退出、错误信息指出字段、不产出任何文件。
//
// 场景「地址不是 wss」「caPem 里混进了私钥」：起子进程跑 dist.mts（process.execPath，参数数组，不经 shell，spawnTracked 登记），
// 连接文件不合规时 dist.mts 在打包（esbuild、electron-builder）之前就退出，所以很快；等 exit 事件，期限 DIST_EXIT_MS。
// "没有产出安装包"：--out 指向临时目录下一个还不存在的子目录，退出后它不存在或是空的。
// 「合规的连接文件」「不带连接文件」要真的打一次包，是端到端层的（用户决定不做），这里不写。
//
// 造数据：证书和私钥是 bundle-helpers.ts 的 testPems()（测试里生成的假 CA 和私钥）；连接文件写在 makeTempDir 里。
import type { ChildProcess } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, test } from 'vitest';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';
import { builderArgs, CONNECTION_FILE_NAME, parseDistArgs } from '../../../scripts/dist-args.mts';
import { pemLines, testPems, writeConnectionFile } from '../desktop-client/bundle-helpers.ts';
import type { TestPems } from '../desktop-client/bundle-helpers.ts';

const CLIENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const REPO_ROOT = path.resolve(CLIENT_DIR, '..');
const DIST_SCRIPT = path.join(CLIENT_DIR, 'scripts', 'dist.mts');
/** 等 dist.mts 退出的期限：不合规时在打包之前就退出，只有 node 启动和读一个小文件（几百毫秒到一两秒）。 */
const DIST_EXIT_MS = 20_000;
/** 子进程用例的期限：上面的等待加上收尾（超时时结束子进程）。 */
const DIST_TEST_TIMEOUT_MS = DIST_EXIT_MS + 5_000;

let p: TestPems;
beforeAll(async () => {
  p = await testPems();
});

// ---------- parseDistArgs ----------

describe('parseDistArgs', () => {
  test('dist.mts 的参数：不带参数时什么也不设', () => {
    expect(parseDistArgs([])).toEqual({});
  });

  test('dist.mts 的参数：--out、--connection 按当前目录解析成绝对路径，顺序不限', () => {
    expect(parseDistArgs(['--out', 'deepsea-test-out'])).toEqual({ out: path.resolve('deepsea-test-out') });
    expect(parseDistArgs(['--connection', 'deepsea-test-conn.json'])).toEqual({ connection: path.resolve('deepsea-test-conn.json') });
    const abs = path.resolve('deepsea-test-abs', 'conn.json');
    expect(parseDistArgs(['--connection', abs, '--out', 'o'])).toEqual({ connection: abs, out: path.resolve('o') });
    expect(parseDistArgs(['--out', 'o', '--connection', abs])).toEqual({ connection: abs, out: path.resolve('o') });
  });

  test('dist.mts 的参数：不认识的参数报错，信息里写明是哪个', () => {
    expect(() => parseDistArgs(['--deepsea-test-unknown'])).toThrow(/--deepsea-test-unknown/);
    expect(() => parseDistArgs(['stray'])).toThrow(/stray/);
    expect(() => parseDistArgs(['--out', 'o', '--conection', 'c.json'])).toThrow(/--conection/);
  });

  test('dist.mts 的参数：缺值（在末尾、空串、后面紧跟另一个参数）报错，信息里写明是哪个参数', () => {
    expect(() => parseDistArgs(['--out'])).toThrow(/--out/);
    expect(() => parseDistArgs(['--connection'])).toThrow(/--connection/);
    expect(() => parseDistArgs(['--connection', ''])).toThrow(/--connection/);
    expect(() => parseDistArgs(['--connection', '--out', 'o'])).toThrow(/--connection/);
    expect(() => parseDistArgs(['--out', '--connection', 'c.json'])).toThrow(/--out/);
  });

  test('dist.mts 的参数：同一个参数给两次报错', () => {
    expect(() => parseDistArgs(['--out', 'a', '--out', 'b'])).toThrow(/--out/);
    expect(() => parseDistArgs(['--connection', 'a.json', '--connection', 'b.json'])).toThrow(/--connection/);
  });
});

// ---------- builderArgs ----------

describe('builderArgs', () => {
  const clientDir = path.resolve('deepsea-test-client');
  const out = path.resolve('deepsea-test-out');
  const staged = path.resolve('deepsea-test-stage', CONNECTION_FILE_NAME);
  const BASE = ['--win', 'zip', '--x64', '--projectDir', clientDir];

  test('dist.mts 交给 electron-builder 的参数：不带 out、没有连接文件时就是 --win zip --x64 --projectDir', () => {
    expect(builderArgs(clientDir, {}, null)).toEqual(BASE);
  });

  test('dist.mts 交给 electron-builder 的参数：有 out 时加产物目录，没有连接文件时不提 extraResources', () => {
    const args = builderArgs(clientDir, { out }, null);
    expect(args.slice(0, BASE.length)).toEqual(BASE);
    expect(args.some((a) => a.includes(out))).toBe(true);
    expect(args.join(' ')).not.toContain('extraResources');
    expect(args.join(' ')).not.toContain(CONNECTION_FILE_NAME);
  });

  test('dist.mts 交给 electron-builder 的参数：只给了 connection 选项、没有暂存的连接文件时也不打进包', () => {
    const args = builderArgs(clientDir, { connection: path.resolve('deepsea-test-conn.json') }, null);
    expect(args).toEqual(BASE);
  });

  test('dist.mts 交给 electron-builder 的参数：有暂存的连接文件时作为 extraResources 打进 resources/deepsea-connection.json', () => {
    const args = builderArgs(clientDir, { out, connection: path.resolve('deepsea-test-conn.json') }, staged);
    expect(args.slice(0, BASE.length)).toEqual(BASE);
    const joined = args.join(' ');
    expect(joined).toContain('extraResources');
    expect(args.some((a) => a.includes(staged))).toBe(true);
    expect(args.some((a) => a.includes(CONNECTION_FILE_NAME) && !a.includes(staged))).toBe(true);
    expect(args.some((a) => a.includes(out))).toBe(true);
    // 交给 builder 的是暂存的那份，不是用户给的原文件
    expect(joined).not.toContain(path.resolve('deepsea-test-conn.json'));
  });
});

// ---------- dist.mts --connection <不合规的文件> ----------

interface DistRun {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/** 跑 dist.mts，等 exit 事件；超过 DIST_EXIT_MS 就结束它并报错。 */
function runDist(args: string[]): Promise<DistRun> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawnTracked(process.execPath, [DIST_SCRIPT, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`dist.mts 过了 ${DIST_EXIT_MS} 毫秒还没退出（不合规的连接文件应在打包之前退出）；stderr：${stderr}`));
    }, DIST_EXIT_MS);
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

/** out 目录不存在，或者存在但是空的。 */
function expectNothingProduced(out: string): void {
  if (!existsSync(out)) return;
  expect(readdirSync(out, { recursive: true }), `${out} 里不应有任何文件`).toEqual([]);
}

test('连接文件的格式 / 地址不是 wss：dist.mts --connection 的 url 是 ws://，以非 0 退出，错误信息指出是 url，没有产出安装包', { timeout: DIST_TEST_TIMEOUT_MS }, async () => {
  const dir = makeTempDir('dist-ws');
  const file = writeConnectionFile(dir, { v: 1, url: 'ws://frps.example.com:18444/client', caPem: p.caA.certPem }, 'conn.json');
  const out = path.join(dir, 'out');
  const r = await runDist(['--connection', file, '--out', out]);
  expect(r.signal, `不应被信号结束；stderr：${r.stderr}`).toBeNull();
  expect(r.code, `应以非 0 退出；stderr：${r.stderr}`).not.toBe(0);
  expect(r.stderr).toContain('url');
  expectNothingProduced(out);
});

test('连接文件的格式 / caPem 里混进了私钥：dist.mts --connection 以非 0 退出，错误信息指出是 caPem，不回显它的内容，没有产出安装包', { timeout: DIST_TEST_TIMEOUT_MS }, async () => {
  const dir = makeTempDir('dist-key');
  const file = writeConnectionFile(dir, { v: 1, url: 'wss://frps.example.com:18444/client', caPem: p.caA.certPem + p.caA.keyPem }, 'conn.json');
  const out = path.join(dir, 'out');
  const r = await runDist(['--connection', file, '--out', out]);
  expect(r.signal, `不应被信号结束；stderr：${r.stderr}`).toBeNull();
  expect(r.code, `应以非 0 退出；stderr：${r.stderr}`).not.toBe(0);
  expect(r.stderr).toContain('caPem');
  for (const line of pemLines(p.caA.keyPem)) {
    expect(r.stderr, `stderr 不应回显私钥的这一行：${line}`).not.toContain(line);
    expect(r.stdout, `stdout 不应回显私钥的这一行：${line}`).not.toContain(line);
  }
  expectNothingProduced(out);
});
