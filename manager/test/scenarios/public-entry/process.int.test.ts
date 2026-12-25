// 场景测试（集成层，只在 Windows 上收集）：public-entry / 托管 frpc 进程。
// 依据：openspec/changes/p3b-vm-access/specs/public-entry/spec.md「托管 frpc 进程」（启用后连上、frpc 被结束、停用、管理端退出）；
//       design.md 决策 7「进程」（参数数组启动、记下 PID、退出了按退避重启、停用改配置管理端退出时按 PID 结束）；tasks.md 15.3。
//
// 前三个用进程内的测试管理端；「管理端退出」起真的 serve 子进程（和 admin-console 的 init.int、admin-logs.int 一样：
// 子进程跑 init，再把 hyperv.enabled 设成假、三个入口监听 127.0.0.1:0，起 serve），经后台 HTTP 接口启用公网入口，
// 按 serve 的 PID 查它的子进程 frpc.exe（ParentProcessId），给 serve 发 SIGTERM 等它退出，之后那个 frpc 的 PID 不在了。
//
// 注意：Node 在 Windows 上 child.kill('SIGTERM') 是 TerminateProcess，serve 的 SIGTERM 处理函数没有机会运行
// （admin-logs.int 也是这样结束 serve 的）。所以这个用例要求的是：管理端被结束时它起的 frpc 也跟着不在。
import type { ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { DB_FILE } from '../../../src/data-dir.ts';
import { FRP_VENDOR_DIR } from '../../../src/frp/binary.ts';
import { openStore } from '../../../src/store/index.ts';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { sleep } from '../helpers.ts';
import {
  assertVendorBinaries,
  CONNECT_DEADLINE_MS,
  enableBody,
  freePort,
  frpcChildrenOf,
  frpcPid,
  FINAL_SWEEP_MS,
  frpcPidsOf,
  killLeftoverFrpc,
  killLeftoverKnownFrpc,
  mustPut,
  PE_PATH,
  POLL_MS,
  rememberFrpc,
  startFrps,
  startPeManager,
  stillAlive,
  stopAllFrps,
  waitFrpcProcess,
  waitGone,
  waitView,
} from './frp-helpers.ts';
import type { ProcInfo } from './frp-helpers.ts';

const FRP_TIMEOUT_MS = 120_000;
/** frpc 被结束后管理端重新起一个的期限：首次退避 1 秒，加上起 exe 和登录（宿主机忙时几秒）。 */
const RESTART_DEADLINE_MS = 30_000;
/** 停用后 frpc 不在、状态 disabled 的期限。 */
const STOP_DEADLINE_MS = 15_000;
/** serve 子进程一个阶段（init 跑完、写出 listening、退出）最多等多久。 */
const CHILD_DEADLINE_MS = 30_000;
/** 一次后台 HTTP 请求的期限。 */
const REQUEST_DEADLINE_MS = 10_000;

const MAIN = fileURLToPath(new URL('../../../src/main.ts', import.meta.url));
const ADMIN = 'admin';
const ADMIN_PASSWORD = 'deepsea-test-pe-admin-1';

let tm: TestManager | undefined;
const serves = new Set<ChildProcess>();
afterEach(async () => {
  const frpcPids = frpcPidsOf(tm);
  try {
    await tm?.stop();
  } finally {
    tm = undefined;
    for (const c of serves) if (c.exitCode === null && c.signalCode === null) c.kill();
    serves.clear();
    await stopAllFrps();
  }
  const leftover = await killLeftoverKnownFrpc(frpcPids);
  expect(leftover, '管理端关闭后不应还有它起的 frpc（已按 PID 结束）').toBe(0);
});

afterAll(async () => {
  const leftover = await killLeftoverFrpc();
  expect(leftover, '整个文件跑完后不应还有本进程起的 frpc（已按 PID 结束）').toBe(0);
}, FINAL_SWEEP_MS);

beforeAll(async () => {
  await assertVendorBinaries();
});

describe('public-entry / 托管 frpc 进程 / 启用后连上', () => {
  test('本机有一个 frps 在跑，管理员按它的地址、端口和 token 启用公网入口：状态先是 starting，随后变为 connected', async () => {
    const frps = await startFrps({ token: 'deepsea-test-frp-token' });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    const v = await mustPut(s, enableBody(frps.bindPort, remotePort));
    expect(v.enabled).toBe(true);
    expect(v.status, '保存后的响应里状态先是 starting').toBe('starting');
    const p = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);
    expect(path.normalize(p.path).toLowerCase()).toBe(path.join(FRP_VENDOR_DIR, 'frpc.exe').toLowerCase());
    expect(p.ppid, 'frpc 是管理端（本进程）直接起的').toBe(process.pid);
    await waitView(s, (x) => x.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
  }, FRP_TIMEOUT_MS);
});

describe('public-entry / 托管 frpc 进程 / frpc 被结束', () => {
  test('公网入口是 connected，frpc 进程被外部结束：管理端重新启动了一个 frpc，状态回到 connected', async () => {
    const frps = await startFrps({ token: 'deepsea-test-frp-token' });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frps.bindPort, remotePort));
    await waitView(s, (x) => x.status === 'connected', '第一次 connected', CONNECT_DEADLINE_MS);
    const first = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);

    // 外部结束：按管理端给出的 PID（这个进程是本测试里的管理端起的）
    process.kill(first.pid);
    expect(await waitGone(first), '前提：frpc 已被结束').toBe(true);

    const second = await waitFrpcProcess(m, RESTART_DEADLINE_MS, first.pid);
    expect(second.pid).not.toBe(first.pid);
    expect(second.ppid).toBe(process.pid);
    await waitView(s, (x) => x.status === 'connected', '重启后回到 connected', RESTART_DEADLINE_MS);
    expect(frpcPid(m)).toBe(second.pid);
  }, FRP_TIMEOUT_MS);
});

describe('public-entry / 托管 frpc 进程 / 停用', () => {
  test('管理员停用公网入口：管理端启动的 frpc 进程已经不在，状态为 disabled', async () => {
    const frps = await startFrps({ token: 'deepsea-test-frp-token' });
    const remotePort = await freePort();
    const { m, s } = await startPeManager();
    tm = m;
    await mustPut(s, enableBody(frps.bindPort, remotePort));
    await waitView(s, (x) => x.status === 'connected', 'connected', CONNECT_DEADLINE_MS);
    const p = await waitFrpcProcess(m, CONNECT_DEADLINE_MS);

    const v = await mustPut(s, { enabled: false });
    expect(v.enabled).toBe(false);
    expect(await waitGone(p, STOP_DEADLINE_MS), '停用后 frpc 应当不在').toBe(true);
    await waitView(s, (x) => x.status === 'disabled', 'disabled', STOP_DEADLINE_MS);
    expect(frpcPid(m)).toBeUndefined();
    // 不再重启：过了首次退避也没有新的 frpc
    await sleep(2_000);
    expect(frpcPid(m)).toBeUndefined();
    expect(await frpcChildrenOf(process.pid, p.createdMs + 1)).toEqual([]);
  }, FRP_TIMEOUT_MS);
});

// ---- serve 子进程 ----

function collect(child: ChildProcess): () => string {
  let out = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (out += d));
  return () => out;
}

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

async function runInit(dataDir: string): Promise<void> {
  const child = spawnTracked(process.execPath, [MAIN, 'init', '--data-dir', dataDir, '--skip-acl'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = collect(child);
  child.stdin!.on('error', () => {});
  child.stdin!.end(`${ADMIN}\n${ADMIN_PASSWORD}\n`);
  try {
    const code = await waitExit(child, 'init');
    expect(code, out()).toBe(0);
  } finally {
    child.stdin!.destroy();
  }
}

function findListening(text: string): Record<string, any> | undefined {
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line) as Record<string, any>;
      if (e.event === 'listening') return e;
    } catch {
      // 不是 JSON 或还没收全
    }
  }
  return undefined;
}

async function startServe(dataDir: string): Promise<{ child: ChildProcess; adminPort: number; startedMs: number; output: () => string }> {
  const startedMs = Date.now();
  const child = spawnTracked(process.execPath, [MAIN, 'serve', '--data-dir', dataDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  serves.add(child);
  const output = collect(child);
  const entry = await new Promise<Record<string, any>>((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | undefined, e?: Record<string, any>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(e!);
    };
    const timer = setTimeout(() => finish(new Error(`serve 在 ${CHILD_DEADLINE_MS} 毫秒内没有写出 listening：${output()}`)), CHILD_DEADLINE_MS);
    child.stderr!.on('data', () => {
      const e = findListening(output());
      if (e !== undefined) finish(undefined, e);
    });
    child.once('exit', (code) => finish(new Error(`serve 提前退出（${code}）：${output()}`)));
  });
  const adminPort = entry.admin?.port;
  if (typeof adminPort !== 'number' || adminPort <= 0) throw new Error(`listening 日志里没有后台端口：${JSON.stringify(entry)}`);
  return { child, adminPort, startedMs, output };
}

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
}

function adminHttp(port: number, method: string, urlPath: string, body: unknown, cookie?: string): Promise<Res> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method,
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
    const timer = setTimeout(() => req.destroy(new Error(`${method} ${urlPath} 超时`)), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

/**
 * withFrps：frps 在跑、frpc 已经连上。连上以后 frpc 几乎不往输出里写东西，管理端没了也不会因为写不进输出而退出：
 * 这时只有管理端这边的收拾（看门进程）能让它跟着结束。frps 不在时 frpc 一直打重连的警告。
 */
async function exitScenario(withFrps: boolean): Promise<void> {
    const dataDir = path.join(makeTempDir('peserve'), 'data');
    mkdirSync(dataDir);
    await runInit(dataDir);
    const store = openStore(path.join(dataDir, DB_FILE));
    try {
      // serve 在 Windows 上默认用 Hyper-V（会在后台下载、构建镜像）：这里只测公网入口，关掉它
      store.settings.setMany({
        'hyperv.enabled': false,
        'agentEntry.host': '127.0.0.1',
        'agentEntry.port': 0,
        'clientEntry.host': '127.0.0.1',
        'clientEntry.port': 0,
        'admin.port': 0,
      });
    } finally {
      store.close();
    }
    // frps 不在也会起 frpc（loginFailExit = false）
    const frpsPort = withFrps ? (await startFrps({ token: 'deepsea-test-frp-token' })).bindPort : await freePort();
    const remotePort = await freePort();

    const serve = await startServe(dataDir);
    const login = await adminHttp(serve.adminPort, 'POST', '/admin/api/login', { username: ADMIN, password: ADMIN_PASSWORD });
    expect(login.status, login.text).toBe(200);
    const set = [login.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith('deepsea_admin='));
    expect(set).toBeDefined();
    const cookie = set!.split(';')[0]!;
    const put = await adminHttp(serve.adminPort, 'PUT', PE_PATH, enableBody(frpsPort, remotePort), cookie);
    expect(put.status, put.text).toBe(200);

    // 按 serve 的 PID 找它起的 frpc.exe
    let frpc: ProcInfo | undefined;
    const deadline = Date.now() + CONNECT_DEADLINE_MS;
    while (frpc === undefined) {
      const kids = await frpcChildrenOf(serve.child.pid!, serve.startedMs);
      if (kids.length > 0) {
        expect(kids, 'serve 只起一个 frpc').toHaveLength(1);
        frpc = kids[0]!;
        rememberFrpc(frpc);
        break;
      }
      if (Date.now() > deadline) throw new Error(`serve 在 ${CONNECT_DEADLINE_MS} 毫秒内没有起 frpc：${serve.output().slice(-2000)}`);
      await sleep(POLL_MS);
    }
    expect(path.normalize(frpc.path).toLowerCase()).toBe(path.join(FRP_VENDOR_DIR, 'frpc.exe').toLowerCase());
    expect(await stillAlive(frpc), '前提：frpc 在跑').toBe(true);
    if (withFrps) {
      // 前提：frpc 连上了 frps
      const until = Date.now() + CONNECT_DEADLINE_MS;
      for (;;) {
        const g = await adminHttp(serve.adminPort, 'GET', PE_PATH, {}, cookie);
        if (g.status === 200 && (JSON.parse(g.text) as { status?: string }).status === 'connected') break;
        if (Date.now() > until) throw new Error(`前提：${CONNECT_DEADLINE_MS} 毫秒内没连上 frps：${g.text}`);
        await sleep(POLL_MS);
      }
    }

    const exited = waitExit(serve.child, 'serve');
    serve.child.kill('SIGTERM');
    await exited;
    expect(await waitGone(frpc), '管理端退出后它起的 frpc 应当不在').toBe(true);
}

describe('public-entry / 托管 frpc 进程 / 管理端退出', () => {
  test('公网入口启用着，管理端收到退出信号并退出：它启动的 frpc 进程已经不在', async () => {
    await exitScenario(false);
  }, FRP_TIMEOUT_MS + 2 * CHILD_DEADLINE_MS);

  test('frpc 已经连上 frps（不再往输出里写东西）时管理端退出：它启动的 frpc 进程也已经不在', async () => {
    await exitScenario(true);
  }, FRP_TIMEOUT_MS + 2 * CHILD_DEADLINE_MS);
});
