// 场景测试（Linux 层）：agent-upgrade / VM 里先装好再切换，连不回就退回
// 依据：openspec/changes/p3b-vm-access/specs/agent-upgrade/spec.md「VM 里先装好再切换，连不回就退回」的"升级成功""装依赖失败"
// "新版本连不回""版本参数不合规"；design.md 决策 9「VM 里的布局」（install-agent.sh、deepsea-agent-upgrade 的步骤）。
// "真实的 VM 上升级和退回"是端到端，放第 23 组的全链路。
//
// 做法：`DEEPSEA_UPGRADE_ROOT` 指向 makeTempDir 建的临时根，脚本的所有路径都在它下面；`systemctl`、`pnpm` 用 PATH 最前面的替身，
// 只记录调用，不碰真实的服务和网络。systemctl 的替身在"能连上"的用例里把 `$ROOT/opt/deepsea/agent/VERSION` 写进连上标记，
// 模拟新版本的中转端连回管理端。等新版本连上的时间用 `DEEPSEA_UPGRADE_WAIT_SEC` 缩短（脚本里默认 120 秒）。
// 装包脚本 install-agent.sh 从仓库复制到 `$ROOT/usr/local/lib/deepsea/`；包用 buildTar 造一个小 tar。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { HYPERV_DIR } from '../../../../manager/src/hyperv/image/inputs.ts';
import { buildTar } from '../../../../manager/src/hyperv/image/tar.ts';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';

const GUEST = path.join(HYPERV_DIR, 'guest', 'agent');
const UPGRADE = path.join(GUEST, 'deepsea-agent-upgrade');
const INSTALL = path.join(GUEST, 'install-agent.sh');

const OLDER = '1111111111111111';
const OLD = '2222222222222222';
const NEW = '0123456789abcdef';

/** 一次脚本运行的期限（spawnSync 到时结束它自己起的这个进程）。等待最长的用例是 WAIT_SEC 秒。 */
const RUN_MS = 30_000;
const TEST_MS = 45_000;

/** 小 tar：几个文件，路径和真实的中转端包一样相对仓库根目录。 */
const PACKAGE_FILES: Record<string, string> = {
  'package.json': '{"name":"deepsea-test-root","private":true}\n',
  'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
  'agent/package.json': '{"name":"@deepsea/agent","private":true}\n',
  'agent/src/main.ts': "console.log('deepsea-test');\n",
};

type Connect = 'new' | 'never' | 'old';

interface Env {
  /** 临时根的上一层：脚本不该在临时根以外建任何东西。 */
  outer: string;
  root: string;
  tar: string;
  link: string;
  calls: string;
  env: NodeJS.ProcessEnv;
}

const at = (e: Env, rel: string): string => path.join(e.root, ...rel.split('/'));
const verDir = (e: Env, v: string): string => at(e, `opt/deepsea/agent-${v}`);

/**
 * 建临时根：已装好的 agent-OLDER、agent-OLD，链接 agent → agent-OLD（当前版本）；暂存目录里放新版本的 tar；
 * 子账号的家目录里放几个文件；运行时目录 run/deepsea-agent 里是旧版本留下的连上标记。
 * connect：systemctl 替身被调用 restart 时往连上标记里写什么（new：链接当前指向的版本，即新中转端连上；never：不写；
 * old：总写旧版本）。pnpmFails：pnpm 替身以 1 退出。
 */
function setup(opts: { connect: Connect; pnpmFails?: boolean; waitSec?: number }): Env {
  const outer = makeTempDir('agent-upgrade');
  const root = path.join(outer, 'root');
  const bin = path.join(outer, 'bin');
  const calls = path.join(outer, 'calls.log');
  mkdirSync(bin);
  for (const d of ['opt/deepsea', 'var/lib/deepsea/upgrade', 'run/deepsea-agent', 'usr/local/lib/deepsea', 'home/deepsea/.claude/projects/-home-deepsea-work', 'home/deepsea/work']) {
    mkdirSync(path.join(root, ...d.split('/')), { recursive: true });
  }
  for (const v of [OLDER, OLD]) {
    const d = path.join(root, 'opt', 'deepsea', `agent-${v}`);
    mkdirSync(path.join(d, 'agent', 'src'), { recursive: true });
    writeFileSync(path.join(d, 'VERSION'), `${v}\n`);
    writeFileSync(path.join(d, 'agent', 'src', 'main.ts'), `// ${v}\n`);
  }
  const link = path.join(root, 'opt', 'deepsea', 'agent');
  symlinkSync(`agent-${OLD}`, link);
  writeFileSync(path.join(root, 'opt', 'deepsea', 'notes.txt'), 'not a version directory\n');
  writeFileSync(path.join(root, 'run', 'deepsea-agent', 'connected'), OLD);
  writeFileSync(path.join(root, 'home', 'deepsea', 'work', 'notes.txt'), 'deepsea-test user file\n');
  writeFileSync(path.join(root, 'home', 'deepsea', '.claude', 'projects', '-home-deepsea-work', 's1.jsonl'), '{"type":"user"}\n');

  const tar = path.join(root, 'var', 'lib', 'deepsea', 'upgrade', `${NEW}.tar`);
  writeFileSync(tar, buildTar(Object.entries(PACKAGE_FILES).map(([p, data]) => ({ path: p, data: Buffer.from(data) }))));

  // 装包脚本照镜像里的位置放（仓库里没有这个文件时这里就失败）
  const installAt = path.join(root, 'usr', 'local', 'lib', 'deepsea', 'install-agent.sh');
  copyFileSync(INSTALL, installAt);
  chmodSync(installAt, 0o755);

  const fake = (name: string, body: string): void => {
    const p = path.join(bin, name);
    writeFileSync(p, `#!/bin/bash\n${body}\n`);
    chmodSync(p, 0o755);
  };
  const marker = '"$DEEPSEA_UPGRADE_ROOT/run/deepsea-agent/connected"';
  const write =
    opts.connect === 'new'
      ? `cat "$DEEPSEA_UPGRADE_ROOT/opt/deepsea/agent/VERSION" | tr -d '\\n' > ${marker}.tmp && mv -f ${marker}.tmp ${marker}`
      : opts.connect === 'old'
        ? `printf '%s' '${OLD}' > ${marker}.tmp && mv -f ${marker}.tmp ${marker}`
        : 'true';
  // systemctl：记下参数、这时链接解析到哪个目录、连上标记在不在
  fake(
    'systemctl',
    [
      `if [ -e ${marker} ]; then m=present; else m=absent; fi`,
      `printf 'systemctl %s | link=%s | marker=%s\\n' "$*" "$(readlink -f "$DEEPSEA_UPGRADE_ROOT/opt/deepsea/agent")" "$m" >> '${calls}'`,
      `if [ "$1" = restart ]; then ${write}; fi`,
      'exit 0',
    ].join('\n'),
  );
  // pnpm：记下参数、工作目录、这时包里的文件是否已经解出来
  fake(
    'pnpm',
    [
      `if [ -f package.json ] && [ -f agent/src/main.ts ]; then x=extracted; else x=missing; fi`,
      `printf 'pnpm %s | cwd=%s | files=%s\\n' "$*" "$(pwd -P)" "$x" >> '${calls}'`,
      `exit ${opts.pnpmFails === true ? 1 : 0}`,
    ].join('\n'),
  );
  return {
    outer,
    root,
    tar,
    link,
    calls,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      DEEPSEA_UPGRADE_ROOT: root,
      DEEPSEA_UPGRADE_WAIT_SEC: String(opts.waitSec ?? 3),
    },
  };
}

function run(e: Env, script: string, args: string[]): { status: number | null; stderr: string; stdout: string; ms: number } {
  const started = Date.now();
  const r = spawnSync('bash', [script, ...args], { env: e.env, encoding: 'utf8', timeout: RUN_MS });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, ms: Date.now() - started };
}

function callLines(e: Env, prefix: 'systemctl' | 'pnpm'): string[] {
  if (!existsSync(e.calls)) return [];
  return readFileSync(e.calls, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(`${prefix} `));
}

/** 链接现在解析到的目录。 */
const current = (e: Env): string => realpathSync(e.link);

interface LastJson {
  version: unknown;
  ok: unknown;
  reason: unknown;
  at: unknown;
}

function readLast(e: Env): LastJson {
  return JSON.parse(readFileSync(at(e, 'var/lib/deepsea/upgrade/last.json'), 'utf8')) as LastJson;
}

/** last.json 的 at：ISO 8601 时间，落在这次运行的前后（秒级精度，前面放宽 1 秒）。 */
function expectAt(value: unknown, started: number): void {
  expect(typeof value).toBe('string');
  expect(value as string).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
  const t = Date.parse(value as string);
  expect(t).toBeGreaterThanOrEqual(started - 1000);
  expect(t).toBeLessThanOrEqual(Date.now() + 1000);
}

/** 一棵目录树的快照（自己递归，不跟随符号链接）：路径 → 类型、权限、内容哈希或链接目标。 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const full = path.join(d, name);
      const rel = path.relative(dir, full);
      const st = lstatSync(full);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) out[rel] = `link ${readlinkSync(full)}`;
      else if (st.isDirectory()) {
        out[rel] = `dir ${mode}`;
        walk(full);
      } else if (st.isFile()) out[rel] = `file ${mode} ${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
      else out[rel] = `other ${mode}`;
    }
  };
  walk(dir);
  return out;
}

/** 目录里每一项（含目录本身）对组和其他用户都没有写权限；以 root 跑时属主是 root。 */
function expectNotWritableByOthers(dir: string): void {
  const check = (p: string): void => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    expect(st.mode & 0o022, `${p} mode ${(st.mode & 0o777).toString(8)}`).toBe(0);
    if (process.getuid?.() === 0) expect(st.uid, `${p} owner`).toBe(0);
    if (st.isDirectory()) for (const n of readdirSync(p)) check(path.join(p, n));
  };
  check(dir);
}

describe('agent-upgrade / VM 里先装好再切换，连不回就退回 / 脚本语法', () => {
  for (const f of [UPGRADE, INSTALL]) {
    test(`bash -n ${path.basename(f)}`, () => {
      expect(existsSync(f), `${f} 存在`).toBe(true);
      const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
    });
  }
});

describe('agent-upgrade / VM 里先装好再切换，连不回就退回 / 升级成功', () => {
  test('新版本装到自己的目录、链接切过去、重启一次后新版本连上：退出 0；结果记为成功；上一个版本的目录还在，更早的被删掉；子账号的文件没变', () => {
    const e = setup({ connect: 'new', waitSec: 5 });
    const home = snapshot(at(e, 'home'));
    const started = Date.now();
    const r = run(e, UPGRADE, [e.tar, NEW]);
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0);

    // 新版本装在 agent-NEW：包里的文件、VERSION（版本加换行），装依赖是在解好的目录里跑的
    const nd = verDir(e, NEW);
    for (const [rel, data] of Object.entries(PACKAGE_FILES)) expect(readFileSync(path.join(nd, ...rel.split('/')), 'utf8'), rel).toBe(data);
    expect(readFileSync(path.join(nd, 'VERSION'), 'utf8')).toBe(`${NEW}\n`);
    const pnpm = callLines(e, 'pnpm');
    expect(pnpm).toEqual([`pnpm install --prod --frozen-lockfile --filter @deepsea/agent... | cwd=${realpathSync(nd)} | files=extracted`]);
    // 安装目录对 deepsea（组、其他用户）不可写
    expectNotWritableByOthers(nd);

    // 当前版本指向新目录；链接仍是符号链接，没有留下 agent.new
    expect(lstatSync(e.link).isSymbolicLink()).toBe(true);
    expect(current(e)).toBe(realpathSync(nd));
    expect(readFileSync(path.join(e.link, 'VERSION'), 'utf8')).toBe(`${NEW}\n`);
    expect(existsSync(at(e, 'opt/deepsea/agent.new'))).toBe(false);

    // 只重启了一次：重启时链接已经指向新目录，旧的连上标记已经删掉
    expect(callLines(e, 'systemctl')).toEqual([`systemctl restart deepsea-agent.service | link=${realpathSync(nd)} | marker=absent`]);

    // 结果记为成功
    const last = readLast(e);
    expect({ version: last.version, ok: last.ok, reason: last.reason }).toEqual({ version: NEW, ok: true, reason: null });
    expectAt(last.at, started);

    // 上一个版本的目录还在，更早的版本目录被删掉；别的文件不动
    expect(readFileSync(path.join(verDir(e, OLD), 'VERSION'), 'utf8')).toBe(`${OLD}\n`);
    expect(existsSync(verDir(e, OLDER))).toBe(false);
    expect(readFileSync(at(e, 'opt/deepsea/notes.txt'), 'utf8')).toBe('not a version directory\n');

    // 子账号的文件和会话记录没被改动
    expect(snapshot(at(e, 'home'))).toEqual(home);
  }, TEST_MS);

  test('连上就算成功，不等满等待时间', () => {
    const e = setup({ connect: 'new', waitSec: 20 });
    const r = run(e, UPGRADE, [e.tar, NEW]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.ms, '替身在重启时就写了标记，脚本应在几秒内结束').toBeLessThan(10_000);
    expect(readLast(e).ok).toBe(true);
  }, TEST_MS);
});

describe('agent-upgrade / VM 里先装好再切换，连不回就退回 / 装依赖失败', () => {
  test('pnpm install 失败：以 1 退出；当前版本没变，中转端没被重启；结果记为失败，原因 install_failed；子账号的文件没变', () => {
    const e = setup({ connect: 'new', pnpmFails: true });
    const linkBefore = readlinkSync(e.link);
    const home = snapshot(at(e, 'home'));
    const started = Date.now();
    const r = run(e, UPGRADE, [e.tar, NEW]);
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(1);

    // 前提：确实走到了装依赖那一步，并且是它失败的
    expect(callLines(e, 'pnpm')).toHaveLength(1);

    // 当前版本没变：链接原样（链接本身没被改写），没有留下 agent.new
    expect(lstatSync(e.link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(e.link)).toBe(linkBefore);
    expect(current(e)).toBe(realpathSync(verDir(e, OLD)));
    expect(existsSync(at(e, 'opt/deepsea/agent.new'))).toBe(false);
    // 中转端没被重启：systemctl 一次都没调
    expect(callLines(e, 'systemctl')).toEqual([]);
    // 旧版本的连上标记还在（没走到删标记那一步）
    expect(readFileSync(at(e, 'run/deepsea-agent/connected'), 'utf8')).toBe(OLD);

    const last = readLast(e);
    expect({ version: last.version, ok: last.ok, reason: last.reason }).toEqual({ version: NEW, ok: false, reason: 'install_failed' });
    expectAt(last.at, started);

    // 已装好的版本都没被删
    expect(readFileSync(path.join(verDir(e, OLD), 'VERSION'), 'utf8')).toBe(`${OLD}\n`);
    expect(readFileSync(path.join(verDir(e, OLDER), 'VERSION'), 'utf8')).toBe(`${OLDER}\n`);
    expect(snapshot(at(e, 'home'))).toEqual(home);
  }, TEST_MS);
});

describe('agent-upgrade / VM 里先装好再切换，连不回就退回 / 新版本连不回', () => {
  test('重启后等满时间新版本没连上：以 1 退出；当前版本切回原来的目录，中转端又被重启一次；结果记为失败，原因 no_connect；子账号的文件没变', () => {
    const waitSec = 2;
    const e = setup({ connect: 'never', waitSec });
    const home = snapshot(at(e, 'home'));
    const started = Date.now();
    const r = run(e, UPGRADE, [e.tar, NEW]);
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(1);
    // 等了 DEEPSEA_UPGRADE_WAIT_SEC 这么久才放弃（每秒查一次，前面放宽 1 秒）
    expect(r.ms).toBeGreaterThanOrEqual((waitSec - 1) * 1000);

    // 第一次重启时链接指向新目录、旧标记已删；第二次重启时已经切回原目录
    expect(callLines(e, 'systemctl')).toEqual([
      `systemctl restart deepsea-agent.service | link=${realpathSync(verDir(e, NEW))} | marker=absent`,
      `systemctl restart deepsea-agent.service | link=${realpathSync(verDir(e, OLD))} | marker=absent`,
    ]);
    expect(lstatSync(e.link).isSymbolicLink()).toBe(true);
    expect(current(e)).toBe(realpathSync(verDir(e, OLD)));
    expect(existsSync(at(e, 'opt/deepsea/agent.new'))).toBe(false);

    const last = readLast(e);
    expect({ version: last.version, ok: last.ok, reason: last.reason }).toEqual({ version: NEW, ok: false, reason: 'no_connect' });
    expectAt(last.at, started);

    // 原来的版本目录还在
    expect(readFileSync(path.join(verDir(e, OLD), 'VERSION'), 'utf8')).toBe(`${OLD}\n`);
    expect(snapshot(at(e, 'home'))).toEqual(home);
  }, TEST_MS);

  test('连上标记出现了但内容不是新版本（还是旧版本）：不算连上，同样切回原目录、再重启，原因 no_connect', () => {
    const e = setup({ connect: 'old', waitSec: 2 });
    const r = run(e, UPGRADE, [e.tar, NEW]);
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(1);
    expect(callLines(e, 'systemctl')).toHaveLength(2);
    expect(current(e)).toBe(realpathSync(verDir(e, OLD)));
    const last = readLast(e);
    expect({ version: last.version, ok: last.ok, reason: last.reason }).toEqual({ version: NEW, ok: false, reason: 'no_connect' });
  }, TEST_MS);
});

describe('agent-upgrade / VM 里先装好再切换，连不回就退回 / 版本参数不合规', () => {
  // 规格的一例是 ../../tmp/x；其余是 ^[0-9a-f]{16}$ 的边界和别的路径写法。
  const badVersions: Array<[string, string]> = [
    ['../../tmp/x', '../../tmp/x'],
    ['空串', ''],
    ['15 个字符', NEW.slice(0, 15)],
    ['17 个字符', `${NEW}0`],
    ['大写', NEW.toUpperCase()],
    ['非十六进制', 'ghijklmnopqrstuv'],
    ['带结尾换行', `${NEW}\n`],
    ['换行后跟路径', `${NEW}\n../../tmp/x`],
    ['斜杠', `01234567/9abcdef`],
    ['点点', `..${NEW.slice(2)}`],
    ['以 - 开头', `-${NEW.slice(1)}`],
  ];
  for (const [label, version] of badVersions) {
    test(`版本 ${label}：以 2 退出，临时根内外什么都没建也没改，当前版本没变，没调 pnpm、systemctl`, () => {
      const e = setup({ connect: 'new' });
      const before = snapshot(e.outer);
      const linkBefore = readlinkSync(e.link);
      const r = run(e, UPGRADE, [e.tar, version]);
      expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(2);
      expect(readlinkSync(e.link)).toBe(linkBefore);
      expect(callLines(e, 'pnpm')).toEqual([]);
      expect(callLines(e, 'systemctl')).toEqual([]);
      // 整个临时目录（含临时根的上一层）和运行前一模一样：没建目录、没写 last.json、没删标记
      expect(existsSync(e.calls)).toBe(false);
      expect(snapshot(e.outer)).toEqual(before);
    }, TEST_MS);
  }

  const badTars: Array<[string, (e: Env) => string]> = [
    ['不存在', (e) => path.join(path.dirname(e.tar), 'missing.tar')],
    ['是目录', (e) => path.dirname(e.tar)],
    ['是字符设备（/dev/null）', () => '/dev/null'],
  ];
  for (const [label, pick] of badTars) {
    test(`tar ${label}：以 2 退出，什么都没建也没改，没调 pnpm、systemctl`, () => {
      const e = setup({ connect: 'new' });
      const before = snapshot(e.outer);
      const r = run(e, UPGRADE, [pick(e), NEW]);
      expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(2);
      expect(callLines(e, 'pnpm')).toEqual([]);
      expect(callLines(e, 'systemctl')).toEqual([]);
      expect(snapshot(e.outer)).toEqual(before);
    }, TEST_MS);
  }

  test('少参数：非 0 退出，什么都没建也没改', () => {
    const e = setup({ connect: 'new' });
    const before = snapshot(e.outer);
    for (const args of [[], [e.tar]]) {
      const r = run(e, UPGRADE, args);
      expect(r.status, `args ${JSON.stringify(args)}: ${r.stderr}`).not.toBe(0);
      expect(r.status).not.toBeNull();
    }
    expect(snapshot(e.outer)).toEqual(before);
  }, TEST_MS);

  test('install-agent.sh 单独调用、版本 ../../tmp/x：以 2 退出，什么都没建，没调 pnpm', () => {
    const e = setup({ connect: 'new' });
    const before = snapshot(e.outer);
    const r = run(e, at(e, 'usr/local/lib/deepsea/install-agent.sh'), [e.tar, '../../tmp/x']);
    expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(2);
    expect(callLines(e, 'pnpm')).toEqual([]);
    expect(snapshot(e.outer)).toEqual(before);
  }, TEST_MS);
});
