// 场景测试：admin-console / 后台凭据不进日志
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「后台凭据不进日志」，design.md 决策 4、7，
// tasks.md 5.1 的安全项（deepsea_as_、管理员密码、私钥不进日志和错误响应）。
//
// 用子进程跑真正的 init 和 serve（和 init.int.test.ts 一样），日志就是它们的 stdout 和 stderr。
// 经 HTTP 登录（先输错一次）、加一个管理员、改一次自己的密码，结束 serve 后在全部输出里找。
import type { ChildProcess } from 'node:child_process';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { DB_FILE } from '../../../src/data-dir.ts';
import { openStore } from '../../../src/store/index.ts';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';

const MAIN = fileURLToPath(new URL('../../../src/main.ts', import.meta.url));

/** 一个子进程（init 跑完、serve 写出 listening、serve 结束）最多等多久：起 node 加 scrypt 和生成密钥。 */
const CHILD_DEADLINE_MS = 10_000;
/** 一次本机回环 HTTP 请求最多等多久（登录、改密码各算一次 scrypt）。 */
const REQUEST_DEADLINE_MS = 5_000;
/** 用例期限：init、serve 启动、serve 结束各按 CHILD_DEADLINE_MS，五个请求各按 REQUEST_DEADLINE_MS，再留收尾的余量。 */
const TEST_TIMEOUT_MS = 3 * CHILD_DEADLINE_MS + 5 * REQUEST_DEADLINE_MS + 5_000;

const ADMIN = 'admin';
const PASSWORD = 'deepsea-test-logs-admin-1';
const NEW_PASSWORD = 'deepsea-test-logs-admin-2';
const WRONG_PASSWORD = 'deepsea-test-logs-wrong';
const OPS = { username: 'ops', password: 'deepsea-test-logs-ops-1' };

function emptyDataDir(label: string): string {
  const dir = path.join(makeTempDir(label), 'data');
  mkdirSync(dir);
  return dir;
}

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

async function runInit(dataDir: string, stdin: string): Promise<{ code: number | null; output: string }> {
  const child = spawnTracked(process.execPath, [MAIN, 'init', '--data-dir', dataDir, '--skip-acl'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = collect(child);
  child.stdin!.on('error', () => {});
  child.stdin!.end(stdin);
  try {
    const code = await waitExit(child, 'init');
    return { code, output: out.stdout() + out.stderr() };
  } finally {
    child.stdin!.destroy();
  }
}

/** 从输出里找 event 为 listening 的 JSON 日志行。 */
function findListening(text: string): Record<string, any> | undefined {
  for (const line of text.split('\n')) {
    try {
      const entry = JSON.parse(line) as Record<string, any>;
      if (entry.event === 'listening') return entry;
    } catch {
      // 还没收全的行，或不是 JSON
    }
  }
  return undefined;
}

/** 起 serve，等到 listening 日志，返回子进程、后台端口和全部输出。 */
async function startServe(dataDir: string): Promise<{ child: ChildProcess; adminPort: number; output: () => string }> {
  // serve 在 Windows 上默认用 Hyper-V（p3b-vm-access 决策 2），会在后台下载并构建镜像；这里只测后台，关掉它
  const db = openStore(path.join(dataDir, DB_FILE));
  db.settings.setMany({ 'hyperv.enabled': false });
  db.close();
  const child = spawnTracked(process.execPath, [MAIN, 'serve', '--data-dir', dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const out = collect(child);
  const entry = await new Promise<Record<string, any>>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | undefined, e?: Record<string, any>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(e!);
    };
    const timer = setTimeout(() => finish(new Error(`serve 在 ${CHILD_DEADLINE_MS} 毫秒内没有写出 listening 日志：${out.stderr()}`)), CHILD_DEADLINE_MS);
    child.stderr!.on('data', () => {
      const e = findListening(out.stderr());
      if (e !== undefined) finish(undefined, e);
    });
    child.once('exit', (code) => finish(new Error(`serve 提前退出（${code}）：${out.stderr()}`)));
  });
  const adminPort = entry.admin?.port;
  if (typeof adminPort !== 'number' || adminPort <= 0) {
    child.kill();
    throw new Error(`listening 日志里没有后台端口：${JSON.stringify(entry)}`);
  }
  return { child, adminPort, output: () => out.stdout() + out.stderr() };
}

async function stopChild(child: ChildProcess): Promise<void> {
  const exited = waitExit(child, 'serve');
  child.kill('SIGTERM');
  await exited;
}

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

/** 向后台发一个改数据的请求：带合格的 Host、Origin 和 X-DeepSea-Admin。 */
function post(port: number, urlPath: string, body: unknown, cookie?: string): Promise<Res> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'x-deepsea-admin': '1',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...(cookie !== undefined ? { cookie } : {}),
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
    const timer = setTimeout(() => req.destroy(new Error(`POST ${urlPath} 超时`)), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

/** 登录成功时的会话 cookie（`deepsea_admin=<凭据>`）。 */
function sessionCookie(res: Res): string {
  const list = [res.headers['set-cookie'] ?? []].flat();
  const c = list.find((x) => x.startsWith('deepsea_admin='));
  expect(c, `Set-Cookie: ${JSON.stringify(list)}`).toBeDefined();
  return c!.split(';')[0]!;
}

test(
  'admin-console / 后台凭据不进日志 / 初始化和登录后的日志',
  async () => {
    const dir = emptyDataDir('adminlogs');
    const init = await runInit(dir, `${ADMIN}\n${PASSWORD}\n`);
    expect(init.code, init.output).toBe(0);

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
    const tokens: string[] = [];
    const responses: string[] = [];
    try {
      const port = serve.adminPort;

      // 先输错一次
      const wrong = await post(port, '/admin/api/login', { username: ADMIN, password: WRONG_PASSWORD });
      expect(wrong.status).toBe(401);
      responses.push(wrong.text);

      const ok = await post(port, '/admin/api/login', { username: ADMIN, password: PASSWORD });
      expect(ok.status).toBe(200);
      const cookie = sessionCookie(ok);
      tokens.push(cookie.slice('deepsea_admin='.length));
      responses.push(ok.text);

      const added = await post(port, '/admin/api/admins', OPS, cookie);
      expect(added.status).toBe(201);
      responses.push(added.text);

      const changed = await post(port, '/admin/api/password', { oldPassword: PASSWORD, newPassword: NEW_PASSWORD }, cookie);
      expect(changed.status).toBe(204);

      // 新密码能登录（再产生一个会话凭据，也不能进日志）
      const again = await post(port, '/admin/api/login', { username: ADMIN, password: NEW_PASSWORD });
      expect(again.status).toBe(200);
      tokens.push(sessionCookie(again).slice('deepsea_admin='.length));
    } finally {
      await stopChild(serve.child);
    }

    const logs = init.output + serve.output();
    // 确认日志确实收到了（listening 之外还有内容时才有意义；至少有 listening）
    expect(findListening(serve.output())).toBeDefined();
    for (const needle of [PASSWORD, NEW_PASSWORD, WRONG_PASSWORD, OPS.password, 'deepsea_as_', 'PRIVATE KEY', ...tokens]) {
      expect(logs, `日志里出现了 ${needle.startsWith('deepsea_as_') ? 'deepsea_as_…' : needle}`).not.toContain(needle);
    }
    // 错误响应和成功响应都不回显密码
    for (const text of responses) {
      for (const needle of [PASSWORD, NEW_PASSWORD, WRONG_PASSWORD, OPS.password]) expect(text).not.toContain(needle);
    }
  },
  TEST_TIMEOUT_MS,
);
