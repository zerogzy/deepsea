// test-vm-remote.sh 在 Linux 上的行为：同步、按需装依赖、加锁、退出码。
// pnpm 换成假的（记下参数），不联网、不真的装依赖；脚本按 test:vm 实际发送的方式（remoteCommand）执行。
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { killTrackedChildren, makeTempDir, spawnTracked } from '../../packages/test-kit/src/index.ts';
import { readRemoteScript, remoteCommand } from './vm-sync.ts';

let base: string;
let root: string;
let work: string;
let log: string;
let fakeBin: string;

const FAKE_PNPM = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
[ "$1" != install ] || echo "ELECTRON_SKIP_BINARY_DOWNLOAD=\${ELECTRON_SKIP_BINARY_DOWNLOAD:-}" >> "$FAKE_LOG.env"
case "$1" in
  install)
    [ "\${FAKE_INSTALL_EXIT:-0}" = 0 ] || exit "$FAKE_INSTALL_EXIT"
    mkdir -p node_modules/dep && echo kept > node_modules/dep/index.js ;;
  test:linux)
    # 模拟测试里漏掉一个后台子进程：它继承了 test:linux 的全部文件描述符。
    if [ -n "\${FAKE_LEAK_PID_FILE:-}" ]; then sleep 30 >/dev/null 2>&1 </dev/null & echo $! > "$FAKE_LEAK_PID_FILE"; fi
    exit "\${FAKE_TEST_EXIT:-0}" ;;
esac
`;

beforeEach(() => {
  base = makeTempDir('vmremote');
  root = path.join(base, 'vm');
  work = path.join(root, 'work');
  log = path.join(base, 'pnpm.log');
  fakeBin = path.join(base, 'bin');
  mkdirSync(fakeBin);
  writeFileSync(path.join(fakeBin, 'pnpm'), FAKE_PNPM);
  chmodSync(path.join(fakeBin, 'pnpm'), 0o755);
});

afterEach(async () => {
  await killTrackedChildren();
});

/** 在临时目录里按给定内容建工作区，打成 tar，和宿主机一样只列文件。 */
function makeTar(files: Record<string, string>): Buffer {
  const src = makeTempDir('vmsrc');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    writeFileSync(path.join(src, rel), content);
  }
  const r = spawnSync('tar', ['-c', '-f', '-', '-C', src, ...Object.keys(files)]);
  expect(r.status).toBe(0);
  return r.stdout;
}

function hostEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('SSH_') || k === 'SSH2_CLIENT' || k === 'BASH_ENV') delete env[k];
  return env;
}

function runRemote(tar: Buffer, testExit = 0, extraEnv: Record<string, string> = {}): SpawnSyncReturns<string> {
  return spawnSync('sh', ['-c', remoteCommand(readRemoteScript())], {
    input: tar,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...hostEnv(),
      // test:vm 经 ssh 跑这些测试时环境里有 SSH_CLIENT、SHLVL 又低，Ubuntu 的 bash 会当自己是
      // sshd 启动的而读 ~/.bashrc，把真 pnpm 的目录插到 PATH 最前面（实测）。
      // 去掉 SSH_* 变量并换掉 HOME，保证用到的是假 pnpm。
      HOME: base,
      DEEPSEA_VM_ROOT: root,
      PATH: `${fakeBin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_TEST_EXIT: String(testExit),
      ...extraEnv,
    },
  });
}

const pnpmCalls = (): string[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

const v1 = { 'package.json': '{"name":"x"}', 'pnpm-lock.yaml': 'v1', 'a.ts': 'a', 'old/b.ts': 'b' };

test('第一次同步：解出文件、装依赖、跑 Linux 专有测试', () => {
  const r = runRemote(makeTar(v1));
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(path.join(work, 'old/b.ts'), 'utf8')).toBe('b');
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'test:linux']);
});

test('装依赖时设 ELECTRON_SKIP_BINARY_DOWNLOAD=1：VM 上不下载 Electron（p1c design.md 决策 2）', () => {
  const r = runRemote(makeTar(v1), 0, { ELECTRON_SKIP_BINARY_DOWNLOAD: '' });
  expect(r.status, r.stderr).toBe(0);
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'test:linux']);
  expect(readFileSync(`${log}.env`, 'utf8')).toBe('ELECTRON_SKIP_BINARY_DOWNLOAD=1\n');
});

test('DEEPSEA_VM_SYNC_ONLY=1：同步、装依赖，不跑测试，退出码 0', () => {
  const r = runRemote(makeTar(v1), 1, { DEEPSEA_VM_SYNC_ONLY: '1' });
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(path.join(work, 'a.ts'), 'utf8')).toBe('a');
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile']);
});

test('依赖清单没变：不再装依赖；宿主机删掉的文件在 VM 里也删掉，node_modules 保留', () => {
  expect(runRemote(makeTar(v1)).status).toBe(0);
  const v2 = { 'package.json': v1['package.json'], 'pnpm-lock.yaml': 'v1', 'a.ts': 'a2' };
  const r = runRemote(makeTar(v2));
  expect(r.status, r.stderr).toBe(0);
  expect(existsSync(path.join(work, 'old/b.ts'))).toBe(false);
  expect(readFileSync(path.join(work, 'a.ts'), 'utf8')).toBe('a2');
  expect(readFileSync(path.join(work, 'node_modules/dep/index.js'), 'utf8')).toBe('kept\n');
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'test:linux', 'test:linux']);
});

test.each([
  ['锁文件变了', { 'pnpm-lock.yaml': 'v2' }],
  ['子包的 package.json 变了', { 'packages/p/package.json': '{}' }],
])('%s：重新装依赖', (_name, extra) => {
  expect(runRemote(makeTar(v1)).status).toBe(0);
  expect(runRemote(makeTar({ ...v1, ...extra })).status).toBe(0);
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'test:linux', 'install --frozen-lockfile', 'test:linux']);
});

test('上次装依赖失败（没写下标记）时，下次重新装', () => {
  expect(runRemote(makeTar(v1)).status).toBe(0);
  writeFileSync(path.join(root, 'deps-stamp'), 'stale\n');
  expect(runRemote(makeTar(v1)).status).toBe(0);
  expect(pnpmCalls().filter((c) => c.startsWith('install'))).toHaveLength(2);
});

test('Linux 专有测试失败时，退出码原样返回', () => {
  const r = runRemote(makeTar(v1), 3);
  expect(r.status).toBe(3);
});

test('tar 数据不完整时失败，不跑测试', () => {
  const tar = makeTar(v1);
  const r = runRemote(tar.subarray(0, 700));
  expect(r.status).not.toBe(0);
  expect(pnpmCalls()).not.toContain('test:linux');
});

test('另一次 test:vm 正在运行时直接退出 75，不动工作目录', async () => {
  expect(runRemote(makeTar(v1)).status).toBe(0);
  const holder = spawnTracked('flock', [path.join(root, 'lock'), '-c', 'echo locked; sleep 30'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve) => holder.stdout!.once('data', () => resolve()));

  const r = runRemote(makeTar({ 'package.json': '{}', 'pnpm-lock.yaml': 'v1' }));
  expect(r.status).toBe(75);
  expect(r.stderr).toContain('另一次 test:vm 正在使用');
  expect(readFileSync(path.join(work, 'a.ts'), 'utf8')).toBe('a');
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'test:linux']);
});

test('测试漏下的后台子进程不会继承锁，下一次 test:vm 照常运行', () => {
  const pidFile = path.join(base, 'leak.pid');
  expect(runRemote(makeTar(v1), 0, { FAKE_LEAK_PID_FILE: pidFile }).status).toBe(0);
  const leaked = Number(readFileSync(pidFile, 'utf8'));
  try {
    expect(process.kill(leaked, 0)).toBe(true);
    const r = runRemote(makeTar(v1));
    expect(r.status, r.stderr).toBe(0);
  } finally {
    // 只结束本测试自己留下的那个 sleep（按记下的 PID）。
    try {
      process.kill(leaked, 'SIGKILL');
    } catch {
      // 已经不在了。
    }
  }
});

test('装依赖失败时：退出码非 0，不跑测试，不写下依赖标记', () => {
  const r = runRemote(makeTar(v1), 0, { FAKE_INSTALL_EXIT: '4' });
  expect(r.status).toBe(4);
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile']);
  expect(existsSync(path.join(root, 'deps-stamp'))).toBe(false);
  // 下一次（装依赖成功）会重新装，再跑测试。
  expect(runRemote(makeTar(v1)).status).toBe(0);
  expect(pnpmCalls()).toEqual(['install --frozen-lockfile', 'install --frozen-lockfile', 'test:linux']);
});

// p1b-followups design.md 决策 4：没有默认目录，漏传 DEEPSEA_VM_ROOT 的调用方直接失败，不悄悄用回共用目录。
test.each([
  ['未设置', undefined],
  ['为空', ''],
])('DEEPSEA_VM_ROOT %s：以 2 退出，标准错误说明原因，HOME 下不新建目录，不装依赖也不跑测试', (_what, value) => {
  const env: NodeJS.ProcessEnv = {
    ...hostEnv(),
    HOME: base,
    PATH: `${fakeBin}:${process.env.PATH}`,
    FAKE_LOG: log,
  };
  // test:vm 在 VM 里跑本测试时，进程环境里有 test:vm 自己 export 的 DEEPSEA_VM_ROOT，要先去掉。
  delete env['DEEPSEA_VM_ROOT'];
  if (value !== undefined) env['DEEPSEA_VM_ROOT'] = value;
  const before = readdirSync(base).sort();
  const r = spawnSync('sh', ['-c', remoteCommand(readRemoteScript())], {
    input: makeTar(v1),
    encoding: 'utf8',
    timeout: 30_000,
    env,
  });
  expect(r.status, r.stderr).toBe(2);
  expect(r.stderr).toContain('没有设置 DEEPSEA_VM_ROOT');
  expect(readdirSync(base).sort()).toEqual(before);
  expect(existsSync(path.join(base, 'deepsea-vm'))).toBe(false);
  expect(pnpmCalls()).toEqual([]);
});
