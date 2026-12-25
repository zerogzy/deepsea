// 场景测试：admin-console / 初始化数据目录
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「初始化数据目录」，design.md 决策 2、3、4，
// tasks.md 4.1 的安全项（密码不落地、已初始化不改动、校验不过时不写文件）。
//
// "之后 serve 起来，admin 用这个密码能登录后台"：第 4 组时后台登录 API 还没有，先测了 serve 能起来（等到 listening
// 日志），按 PID 结束后用 openStore 读出 admin 的密码哈希，verifyPassword 对原密码为 true。第 5 组补上 HTTP 那一半：
// serve 起来后经 POST /admin/api/login 用这个密码登录成功，错的密码回 401。
import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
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
/** 一次本机回环 HTTP 请求最多等多久（登录要算一次 scrypt）。 */
const REQUEST_DEADLINE_MS = 5_000;
/** 用例期限：最多起三个子进程，各自按 CHILD_DEADLINE_MS 等；"初始化一个空目录"另有两次登录请求；再留收尾的余量。 */
const TEST_TIMEOUT_MS = 3 * CHILD_DEADLINE_MS + 2 * REQUEST_DEADLINE_MS + 5_000;

const ADMIN = 'admin';
const PASSWORD = 'deepsea-test-admin-1';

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
  // serve 在 Windows 上默认用 Hyper-V（p3b-vm-access 决策 2），会在后台下载并构建镜像；这里只测后台，关掉它
  const db = openStore(path.join(dataDir, DB_FILE));
  db.settings.setMany({ 'hyperv.enabled': false });
  db.close();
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

/** 从 serve 的输出里找 listening 日志，取后台的端口。 */
function listeningAdminPort(output: string): number {
  for (const line of output.split('\n')) {
    try {
      const entry = JSON.parse(line) as { event?: unknown; admin?: { port?: unknown } };
      if (entry.event === 'listening' && typeof entry.admin?.port === 'number') return entry.admin.port;
    } catch {
      // 不是 JSON 的行
    }
  }
  throw new Error(`listening 日志里没有后台端口：${output}`);
}

/** 经 HTTP 登录后台：带合格的 Host、Origin 和 X-DeepSea-Admin。 */
function postLogin(port: number, username: string, password: string): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const payload = JSON.stringify({ username, password });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/admin/api/login',
        method: 'POST',
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'x-deepsea-admin': '1',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text });
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('登录请求超时')), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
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

    // 密码原文不进数据目录（含 deepsea.db-wal 之类）和 init 的输出；私钥不进输出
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
    try {
      // admin 用这个密码经 HTTP 登录后台成功，错的密码 401
      const port = listeningAdminPort(serve.output());
      const ok = await postLogin(port, ADMIN, PASSWORD);
      expect(ok.status, ok.text).toBe(200);
      expect([ok.headers['set-cookie'] ?? []].flat().some((c) => c.startsWith('deepsea_admin='))).toBe(true);
      const wrong = await postLogin(port, ADMIN, 'deepsea-test-admin-2');
      expect(wrong.status).toBe(401);
      expect(wrong.headers['set-cookie']).toBeUndefined();
    } finally {
      await stopChild(serve.child);
    }
    expect(serve.output()).not.toContain(PASSWORD);
    expect(filesContaining(dir, PASSWORD)).toEqual([]);

    // 再确认库里 admin 的哈希能验过这个密码
    const after = openStore(path.join(dir, DB_FILE));
    try {
      const admin = after.admins.byUsername(ADMIN);
      expect(admin).toBeDefined();
      expect(admin!.passwordHash.startsWith('scrypt$15$8$1$')).toBe(true);
      expect(await verifyPassword(admin!.passwordHash, PASSWORD)).toBe(true);
      expect(await verifyPassword(admin!.passwordHash, 'deepsea-test-admin-2')).toBe(false);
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
    const boundary = 'deepsea1';
    expect([...boundary]).toHaveLength(8);
    const ok = await runInit(control, `${ADMIN}\n${boundary}\n`);
    expect(ok.code, `stdout: ${ok.stdout}\nstderr: ${ok.stderr}`).toBe(0);

    const dir = emptyDataDir('initshort');
    const short = 'deepsea';
    expect([...short]).toHaveLength(7);
    const r = await runInit(dir, `${ADMIN}\n${short}\n`);
    expect(r.code).toBe(2);
    // 先校验再写文件：数据库、证书、私钥、临时文件一个都没有
    expect(readdirSync(dir)).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);
