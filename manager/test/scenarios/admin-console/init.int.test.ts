// 场景测试：admin-console / 初始化数据目录
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「初始化数据目录」，design.md 决策 2、3、4，
// tasks.md 4.1 的安全项（密码不落地、已初始化不改动、校验不过时不写文件）。
//
// "之后 serve 起来，admin 用这个密码能登录后台"：后台登录 API 在第 5 组才有。这一组改成：serve 能起来（等到 listening
// 日志），按 PID 结束后用 openStore 读出 admin 的密码哈希，verifyPassword 对原密码为 true。HTTP 登录那一半放第 5 组。
import type { ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { verifyPassword } from '../../../src/accounts/password.ts';
import { AGENT_ENTRY_CERT_FILE, CA_CERT_FILE, CLIENT_ENTRY_CERT_FILE, DB_FILE } from '../../../src/data-dir.ts';
import { openStore } from '../../../src/store/index.ts';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';

const MAIN = fileURLToPath(new URL('../../../src/main.ts', import.meta.url));

/** 一个子进程（init 跑完、serve 写出 listening、serve 结束）最多等多久：起 node 加 scrypt 和生成密钥。 */
const CHILD_DEADLINE_MS = 10_000;
/** 用例期限：最多起三个子进程，各自按 CHILD_DEADLINE_MS 等，再留收尾的余量。 */
const TEST_TIMEOUT_MS = 3 * CHILD_DEADLINE_MS + 5_000;

const ADMIN = 'admin';
const PASSWORD = 'moor-test-admin-1';

/** 新建一个空的数据目录（makeTempDir 的目录里有 pid 文件，所以在它下面再建一层）。 */
function emptyDataDir(label: string): string {
  const dir = path.join(makeTempDir(label), 'data');
  mkdirSync(dir);
  return dir;
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 收集子进程的 stdout、stderr。 */
function collect(child: ChildProcess): { stdout: () => string; stderr: () => string } {
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (err += d));
  return { stdout: () => out, stderr: () => err };
}

/** 等子进程退出（用 exit 事件），超过期限就按 PID 结束它并报错。 */
function waitExit(child: ChildProcess, label: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${label} 在 ${CHILD_DEADLINE_MS} 毫秒内没有退出`));
    }, CHILD_DEADLINE_MS);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/**
 * 跑 init。stdin 给了文本就写进去后结束 stdin；给 null 时 stdin 保持打开、什么都不写
 * （用来确认"已初始化"时不读 stdin 就退出），退出后再关掉。
 */
async function runInit(dataDir: string, stdin: string | null): Promise<RunResult> {
  const child = spawnTracked(process.execPath, [MAIN, 'init', '--data-dir', dataDir, '--skip-acl'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = collect(child);
  // 子进程提前退出时写 stdin 会报 EPIPE，不算测试失败，结果看退出码。
  child.stdin!.on('error', () => {});
  if (stdin !== null) child.stdin!.end(stdin);
  try {
    const code = await waitExit(child, 'init');
    return { code, stdout: out.stdout(), stderr: out.stderr() };
  } finally {
    child.stdin!.destroy();
  }
}

/** 递归列出目录下的文件（不跟随符号链接），返回相对路径 → 内容和修改时间。 */
function snapshot(dir: string): Map<string, { content: Buffer; mtimeMs: number }> {
  const result = new Map<string, { content: Buffer; mtimeMs: number }>();
  const walk = (sub: string): void => {
    for (const name of readdirSync(path.join(dir, sub))) {
      const rel = path.join(sub, name);
      const st = lstatSync(path.join(dir, rel));
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        result.set(rel + path.sep, { content: Buffer.alloc(0), mtimeMs: st.mtimeMs });
        walk(rel);
      } else if (st.isFile()) {
        result.set(rel, { content: readFileSync(path.join(dir, rel)), mtimeMs: st.mtimeMs });
      }
    }
  };
  walk('');
  return result;
}

/** 目录下哪些文件里出现了 needle（按 UTF-8 字节找）。 */
function filesContaining(dir: string, needle: string): string[] {
  const bytes = Buffer.from(needle, 'utf8');
  return [...snapshot(dir)].filter(([, f]) => f.content.includes(bytes)).map(([rel]) => rel);
}

/** 起 serve，等到一条 event 为 listening 的 JSON 日志行。返回子进程和已收到的输出。 */
async function startServe(dataDir: string): Promise<{ child: ChildProcess; output: () => string }> {
  const child = spawnTracked(process.execPath, [MAIN, 'serve', '--data-dir', dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = collect(child);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`serve 在 ${CHILD_DEADLINE_MS} 毫秒内没有写出 listening 日志：${out.stderr()}`)), CHILD_DEADLINE_MS);
    child.stderr!.on('data', () => {
      for (const line of out.stderr().split('\n')) {
        try {
          if ((JSON.parse(line) as { event?: unknown }).event === 'listening') finish();
        } catch {
          // 还没收全的行，或不是 JSON
        }
      }
    });
    child.once('exit', (code) => finish(new Error(`serve 提前退出（${code}）：${out.stderr()}`)));
  });
  return { child, output: () => out.stdout() + out.stderr() };
}

/** 按 PID 结束自己起的子进程，等它退出。 */
async function stopChild(child: ChildProcess): Promise<void> {
  const exited = waitExit(child, 'serve');
  child.kill('SIGTERM');
  await exited;
}

test(
  'admin-console / 初始化数据目录 / 初始化一个空目录',
  async () => {
    const dir = emptyDataDir('init');
    const r = await runInit(dir, `${ADMIN}\n${PASSWORD}\n`);
    expect(r.code, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0);

    const files = readdirSync(dir);
    for (const f of [DB_FILE, CA_CERT_FILE, AGENT_ENTRY_CERT_FILE, CLIENT_ENTRY_CERT_FILE]) expect(files).toContain(f);

    // 密码原文不进数据目录（含 moor.db-wal 之类）和 init 的输出；私钥不进输出
    expect(filesContaining(dir, PASSWORD)).toEqual([]);
    expect(r.stdout + r.stderr).not.toContain(PASSWORD);
    expect(r.stdout + r.stderr).not.toContain('PRIVATE KEY');

    // 测试不能占固定端口：把三个入口改到 127.0.0.1:0 再起 serve
    const store = openStore(path.join(dir, DB_FILE));
    try {
      store.settings.setMany({
        'agentEntry.host': '127.0.0.1',
        'agentEntry.port': 0,
        'clientEntry.host': '127.0.0.1',
        'clientEntry.port': 0,
        'admin.port': 0,
      });
    } finally {
      store.close();
    }

    const serve = await startServe(dir);
    await stopChild(serve.child);
    expect(serve.output()).not.toContain(PASSWORD);
    expect(filesContaining(dir, PASSWORD)).toEqual([]);

    // HTTP 登录那一半放第 5 组；这里确认库里 admin 的哈希能验过这个密码
    const after = openStore(path.join(dir, DB_FILE));
    try {
      const admin = after.admins.byUsername(ADMIN);
      expect(admin).toBeDefined();
      expect(admin!.passwordHash.startsWith('scrypt$15$8$1$')).toBe(true);
      expect(await verifyPassword(admin!.passwordHash, PASSWORD)).toBe(true);
      expect(await verifyPassword(admin!.passwordHash, 'moor-test-admin-2')).toBe(false);
    } finally {
      after.close();
    }
  },
  TEST_TIMEOUT_MS,
);

test(
  'admin-console / 初始化数据目录 / 目录已经初始化过',
  async () => {
    const dir = emptyDataDir('reinit');
    const first = await runInit(dir, `${ADMIN}\n${PASSWORD}\n`);
    expect(first.code, `stdout: ${first.stdout}\nstderr: ${first.stderr}`).toBe(0);
    const before = snapshot(dir);
    expect(before.has(DB_FILE)).toBe(true);

    // stdin 保持打开、不写：已初始化时先查，不读 stdin 就退出（决策 2 第 1 步）
    const r = await runInit(dir, null);
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toMatch(/已初始化|already/i);

    const after = snapshot(dir);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [rel, f] of before) {
      const g = after.get(rel)!;
      expect(g.mtimeMs, `${rel} 的修改时间`).toBe(f.mtimeMs);
      expect(g.content.equals(f.content), `${rel} 的内容`).toBe(true);
    }
  },
  TEST_TIMEOUT_MS,
);

test(
  'admin-console / 初始化数据目录 / 密码太短',
  async () => {
    // 对照：同样的命令给 8 个字符的密码能初始化，确认下面的退出码 2 是因为密码，不是因为命令本身不对
    const control = emptyDataDir('initok');
    const ok = await runInit(control, `${ADMIN}\nmoor-tes\n`);
    expect(ok.code, `stdout: ${ok.stdout}\nstderr: ${ok.stderr}`).toBe(0);

    const dir = emptyDataDir('initshort');
    const short = 'moor-te';
    expect([...short]).toHaveLength(7);
    const r = await runInit(dir, `${ADMIN}\n${short}\n`);
    expect(r.code).toBe(2);
    // 先校验再写文件：数据库、证书、私钥、临时文件一个都没有
    expect(readdirSync(dir)).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);
