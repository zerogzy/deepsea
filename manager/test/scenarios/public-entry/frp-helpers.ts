// public-entry 第 15 组场景测试共用的工具（不是测试文件）：起真的 frps、查 frpc 进程、后台公网入口接口的读写和等状态。
// 只依赖 Node、测试脚手架和 frp/ 下的接口文件（常量、类型），不依赖实现。
//
// 进程安全（CLAUDE.md「测试只结束自己启动的进程」）：
// - frps 由这里用 spawnTracked 以参数数组启动，记下句柄，stopAllFrps 按句柄（即 PID）结束；
// - frpc 由被测的管理端启动。查它只按 PID 或父 PID 查（Win32_Process 的 ProcessId / ParentProcessId），
//   并用创建时间排除"父进程早已退出、PID 被复用"的孤儿；结束前再核对一遍 PID、创建时间和映像名，三者都对上才结束。
//   绝不按进程名找或结束（用户自己的 frpc 也在这台机器上跑）。
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { expect } from 'vitest';
import { FRP_VENDOR_DIR, FRPC_SHA256, FRPS_SHA256, verifyBinary } from '../../../src/frp/binary.ts';
import type { PublicEntryView } from '../../../src/frp/public-entry.ts';
import { makeTempDir, spawnTracked, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager, TestManagerOptions } from '../../../../packages/test-kit/src/index.ts';
import { sleep } from '../helpers.ts';
import { jsonOverTls } from './proxy-helpers.ts';

/** 规格里的假 token。 */
export const FRP_TOKEN = 'deepsea-test-frp-token';
/** 和 FRP_TOKEN 互不包含的另一个假 token（「token 不对」用）。 */
export const OTHER_FRP_TOKEN = 'deepsea-test-wrong-frp-secret';
export const PASSWORD = 'deepsea-test-pass-1';
export const PE_PATH = '/admin/api/public-entry';

/** 等 frps 开始监听 bindPort 的期限（忙碌的宿主机上起一个 exe）。 */
export const FRPS_READY_MS = 15_000;
/** 测试注入的读状态间隔：比默认的 10 秒短，测试快一些。 */
export const FAST_STATUS_MS = 500;
/** 启用后到 connected 的期限（起 frpc、登录 frps、注册代理、下一次读状态；宿主机忙时 exe 启动要几秒）。 */
export const CONNECT_DEADLINE_MS = 30_000;
/** 读一次后台接口时轮询的间隔。 */
export const POLL_MS = 200;
/** 一次 PowerShell 进程查询的期限（宿主机忙时起 powershell 要好几秒）。 */
export const PS_QUERY_MS = 30_000;
/** frpc 进程按 PID 结束后，等它从进程表里消失的期限。 */
export const PROCESS_GONE_MS = 15_000;
/**
 * 整个文件收尾时那次进程快照（afterAll）的期限：一次 PowerShell 冷启动加 Win32_Process 查询，宿主机忙时要 6 到 7 秒、
 * CI 上更慢；它不占每个用例 afterEach 的 10 秒期限，所以单独给。
 */
export const FINAL_SWEEP_MS = 60_000;
/** 一次 TLS 握手、一次 HTTP 请求的期限（经 frps、frpc 转一道）。 */
export const HANDSHAKE_DEADLINE_MS = 10_000;
export const REQUEST_DEADLINE_MS = 10_000;

// ---- 前提 ----

/** 前提：第 13 组装好的 frpc.exe、frps.exe 都在，而且哈希对得上。 */
export async function assertVendorBinaries(): Promise<void> {
  const c = await verifyBinary(path.join(FRP_VENDOR_DIR, 'frpc.exe'), FRPC_SHA256);
  const s = await verifyBinary(path.join(FRP_VENDOR_DIR, 'frps.exe'), FRPS_SHA256);
  expect(c.ok && s.ok, `前提：${FRP_VENDOR_DIR} 里要有校验过的 frpc.exe 和 frps.exe（先跑 node scripts/fetch-frp.ts）`).toBe(true);
}

// ---- 端口 ----

/** 向系统要一个 127.0.0.1 上的空闲端口（listen 0 拿到端口再关）。 */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** 127.0.0.1:port 能不能连上。 */
export function canConnect(port: number, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const finish = (ok: boolean): void => {
      clearTimeout(timer);
      s.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

// ---- frps ----

export interface Frps {
  readonly pid: number;
  readonly bindPort: number;
  output(): string;
  stop(): Promise<void>;
}

const runningFrps = new Set<Frps>();

/**
 * 起一个只听 127.0.0.1 的 frps：bindPort、auth.token，代理也只绑 127.0.0.1。
 * 配置文件写在 deepsea-test-* 临时目录里（不在管理端的数据目录里）。等到 bindPort 能连上才返回。
 */
export async function startFrps(opts: { token: string; bindPort?: number }): Promise<Frps> {
  const bindPort = opts.bindPort ?? (await freePort());
  const dir = makeTempDir('frps');
  const conf = path.join(dir, 'frps.toml');
  writeFileSync(
    conf,
    [
      'bindAddr = "127.0.0.1"',
      `bindPort = ${bindPort}`,
      'proxyBindAddr = "127.0.0.1"',
      'auth.method = "token"',
      `auth.token = "${opts.token}"`,
      'log.to = "console"',
      'log.level = "info"',
      'log.disablePrintColor = true',
      '',
    ].join('\n'),
  );
  const child: ChildProcess = spawnTracked(path.join(FRP_VENDOR_DIR, 'frps.exe'), ['-c', conf], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (out += d));
  let exited = false;
  child.once('exit', () => (exited = true));
  const pid = child.pid;
  if (pid === undefined) throw new Error('frps 没有启动起来（没有 PID）');
  const frps: Frps = {
    pid,
    bindPort,
    output: () => out,
    async stop() {
      runningFrps.delete(frps);
      if (child.exitCode !== null || child.signalCode !== null) return;
      const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill(); // 按 Node 持有的句柄结束（Windows 上是 TerminateProcess），就是我们记下的这个 PID
      await gone;
    },
  };
  runningFrps.add(frps);
  const deadline = Date.now() + FRPS_READY_MS;
  for (;;) {
    if (exited) throw new Error(`frps 提前退出：${out}`);
    if (await canConnect(bindPort, 1_000)) return frps;
    if (Date.now() > deadline) {
      await frps.stop();
      throw new Error(`frps 在 ${FRPS_READY_MS} 毫秒内没有监听 ${bindPort}：${out}`);
    }
    await sleep(100);
  }
}

/** 结束这个文件里起的全部 frps（afterEach 用）。 */
export async function stopAllFrps(): Promise<void> {
  await Promise.all([...runningFrps].map((f) => f.stop()));
}

// ---- 查进程（只按 PID 或父 PID） ----

export interface ProcInfo {
  pid: number;
  ppid: number;
  name: string;
  path: string;
  cmd: string;
  /** 创建时间，Unix 毫秒。 */
  createdMs: number;
}

const PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$q = if ($env:DEEPSEA_TEST_WMI_FILTER -eq 'all') { Get-CimInstance Win32_Process } else { Get-CimInstance Win32_Process -Filter $env:DEEPSEA_TEST_WMI_FILTER }",
  '$list = @($q | ForEach-Object {',
  '  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = [string]$_.Name;',
  '    path = [string]$_.ExecutablePath; cmd = [string]$_.CommandLine; ticks = [string]$_.CreationDate.ToUniversalTime().Ticks } })',
  'ConvertTo-Json -InputObject $list -Compress -Depth 2',
].join('\n');

/**
 * 跑一次 Win32_Process 查询（只读）。filter 只由这里按数字拼出来（ProcessId=… / ParentProcessId=…），或者是 all（一次取全部
 * 进程的快照，按父 PID 在这边筛：宿主机忙时一次 PowerShell 查询要好几秒，收尾时只查一次）。经环境变量交给 PowerShell。
 */
async function queryProcesses(filter: string): Promise<ProcInfo[]> {
  if (filter !== 'all' && !/^(ProcessId|ParentProcessId)=\d+$/.test(filter)) throw new Error(`不允许的进程查询：${filter}`);
  const child = spawnTracked('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_SCRIPT], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, DEEPSEA_TEST_WMI_FILTER: filter },
  });
  let out = '';
  let err = '';
  child.stdout?.on('data', (d) => (out += d));
  child.stderr?.on('data', (d) => (err += d));
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`进程查询 ${filter} 在 ${PS_QUERY_MS} 毫秒内没有结束`));
    }, PS_QUERY_MS);
    child.once('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  if (code !== 0) throw new Error(`进程查询 ${filter} 失败（${code}）：${err}`);
  const text = out.trim();
  const parsed = (text === '' ? [] : JSON.parse(text)) as Array<Record<string, unknown>> | Record<string, unknown>;
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr.map((p) => ({
    pid: Number(p.pid),
    ppid: Number(p.ppid),
    name: String(p.name ?? ''),
    path: String(p.path ?? ''),
    cmd: String(p.cmd ?? ''),
    // .NET ticks（100 纳秒，从 0001-01-01 起）换成 Unix 毫秒
    createdMs: Number((BigInt(String(p.ticks)) - 621355968000000000n) / 10000n),
  }));
}

/** 按 PID 查一个进程；不在时为 undefined。 */
export async function processById(pid: number): Promise<ProcInfo | undefined> {
  return (await queryProcesses(`ProcessId=${pid}`))[0];
}

/**
 * 父进程是 parentPid、映像名是 frpc.exe、而且创建得不早于 notBeforeMs 的进程（排除父进程早已退出、
 * PID 被复用后留下的孤儿：它们的 ParentProcessId 不会更新）。
 */
export async function frpcChildrenOf(parentPid: number, notBeforeMs: number): Promise<ProcInfo[]> {
  return frpcUnder(await queryProcesses('all'), parentPid, notBeforeMs);
}

/** 在一份进程快照里找 parentPid 直接起的 frpc.exe。 */
function frpcUnder(all: readonly ProcInfo[], parentPid: number, notBeforeMs: number): ProcInfo[] {
  return all.filter((p) => p.ppid === parentPid && p.name.toLowerCase() === 'frpc.exe' && p.createdMs >= notBeforeMs - 1_000);
}

/** 这个进程还在：同一个 PID、同一个创建时间（不是复用了 PID 的别的进程）。 */
export async function stillAlive(p: ProcInfo): Promise<boolean> {
  const now = await processById(p.pid);
  return now !== undefined && now.createdMs === p.createdMs && now.name.toLowerCase() === p.name.toLowerCase();
}

/** 轮询直到这个进程不在了；期限内还在返回 false。 */
export async function waitGone(p: ProcInfo, timeoutMs = PROCESS_GONE_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await stillAlive(p))) return true;
    if (Date.now() > deadline) return false;
    await sleep(POLL_MS);
  }
}

/** 本测试进程的启动时刻（Unix 毫秒），用来排除复用了本进程 PID 之前留下的孤儿。 */
export const SELF_START_MS = Date.now() - Math.ceil(process.uptime() * 1000);

const ownedFrpc = new Map<number, ProcInfo>();

/** 记下一个被测管理端起的 frpc（收尾时还在就结束它）。 */
export function rememberFrpc(p: ProcInfo): void {
  ownedFrpc.set(p.pid, p);
}

/** 这个测试管理端到现在起过的全部 frpc 的 PID（从它的 frpc_started 日志里取；管理端关闭后日志还在）。 */
export function frpcPidsOf(m: TestManager | undefined): number[] {
  if (m === undefined) return [];
  return m.logs().flatMap((e) => (e.event === 'frpc_started' && typeof e.pid === 'number' ? [e.pid] : []));
}

/** 这个 PID 上现在有进程（不管是不是原来那个）：process.kill(pid, 0) 不发信号，只查在不在。 */
function pidInUse(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：有进程但没权限，也算在
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 每个用例的收尾（afterEach）：只看已知的 frpc PID（被测管理端日志里的、rememberFrpc 记下的）。都不在了就直接返回 0，
 * 不起 PowerShell；有一个 PID 上还有进程，才走 killLeftoverFrpc 的快照核对（PID 可能已被别的进程复用，那里核对创建时间和
 * 映像名才动手）。管理端日志里没有、也没记下的 frpc，由 afterAll 里的 killLeftoverFrpc 一次快照兜底。
 */
export async function killLeftoverKnownFrpc(pids: readonly number[]): Promise<number> {
  const known = [...new Set([...pids, ...ownedFrpc.keys()])];
  if (!known.some(pidInUse)) {
    ownedFrpc.clear();
    return 0;
  }
  return killLeftoverFrpc();
}

/**
 * 收尾：本测试进程直接起的 frpc（进程内的管理端起的，父 PID 是本进程、创建于本进程启动之后），以及 rememberFrpc 记下的
 * （serve 子进程起的），还在的按 PID 结束。结束前核对 PID、创建时间、映像名，三者都对上才动手。
 * 返回被这里结束的个数（管理端自己该结束它们，收尾时还剩下说明管理端没有收拾干净）。
 */
export async function killLeftoverFrpc(): Promise<number> {
  // 一次快照：找候选和核对还在不在都用它
  const all = await queryProcesses('all');
  const candidates = new Map<number, ProcInfo>(ownedFrpc);
  for (const p of frpcUnder(all, process.pid, SELF_START_MS)) candidates.set(p.pid, p);
  ownedFrpc.clear();
  let killed = 0;
  for (const p of candidates.values()) {
    const now = all.find((x) => x.pid === p.pid);
    if (now === undefined || now.createdMs !== p.createdMs || now.name.toLowerCase() !== p.name.toLowerCase()) continue;
    try {
      process.kill(p.pid);
      killed++;
    } catch {
      // 刚好自己退出了
    }
  }
  return killed;
}

// ---- 管理端和后台接口 ----

export interface PeManager {
  m: TestManager;
  s: AdminClient;
}

/** 起测试管理端（默认读状态间隔 FAST_STATUS_MS；statusIntervalMs 传 null 时不注入，用默认的 10 秒）并登录后台。 */
export async function startPeManager(
  opts: { binaryDir?: string; statusIntervalMs?: number | null; settings?: TestManagerOptions['settings'] } = {},
): Promise<PeManager> {
  const publicEntry: { binaryDir?: string; statusIntervalMs?: number } = {};
  if (opts.binaryDir !== undefined) publicEntry.binaryDir = opts.binaryDir;
  if (opts.statusIntervalMs !== null) publicEntry.statusIntervalMs = opts.statusIntervalMs ?? FAST_STATUS_MS;
  const m = await startTestManager({ ...(opts.settings !== undefined ? { settings: opts.settings } : {}), publicEntry });
  const s = await m.adminSession();
  return { m, s };
}

export async function getView(s: AdminClient): Promise<PublicEntryView> {
  const res = await s.get(PE_PATH);
  expect(res.status, `GET public-entry：${res.text.slice(0, 200)}`).toBe(200);
  return res.body as PublicEntryView;
}

export function putEntry(s: AdminClient, body: Record<string, unknown>): Promise<AdminHttpResponse> {
  return s.put(PE_PATH, body);
}

/** PUT 并要求 200，返回响应里的 PublicEntryView。 */
export async function mustPut(s: AdminClient, body: Record<string, unknown>): Promise<PublicEntryView> {
  const res = await putEntry(s, body);
  expect(res.status, `PUT public-entry：${res.text.slice(0, 300)}`).toBe(200);
  return res.body as PublicEntryView;
}

/** 轮询 GET public-entry 直到 pred 成立；期限内没等到报错（带最后一次的状态）。 */
export async function waitView(s: AdminClient, pred: (v: PublicEntryView) => boolean, what: string, timeoutMs: number): Promise<PublicEntryView> {
  const deadline = Date.now() + timeoutMs;
  let last: PublicEntryView | undefined;
  for (;;) {
    last = await getView(s);
    if (pred(last)) return last;
    if (Date.now() > deadline) throw new Error(`没有等到 ${what}（${timeoutMs} 毫秒内；最后一次：${JSON.stringify(last)}）`);
    await sleep(POLL_MS);
  }
}

/** 当前 frpc 的 PID（进程内句柄）。 */
export function frpcPid(m: TestManager): number | undefined {
  return m.app.publicEntry.frpcPid();
}

/** 等管理端起了 frpc（进程内句柄给出 PID），查出它的进程信息并记下（收尾用）。 */
export async function waitFrpcProcess(m: TestManager, timeoutMs: number, notPid?: number): Promise<ProcInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = frpcPid(m);
    if (pid !== undefined && pid !== notPid) {
      const p = await processById(pid);
      if (p !== undefined) {
        rememberFrpc(p);
        return p;
      }
    }
    if (Date.now() > deadline) throw new Error(`${timeoutMs} 毫秒内管理端没有起新的 frpc（frpcPid=${String(pid)}）`);
    await sleep(POLL_MS);
  }
}

/** 一份连本机 frps 的完整配置（启用）。 */
export function enableBody(frpsPort: number, remotePort: number, token: string = FRP_TOKEN): Record<string, unknown> {
  return { enabled: true, serverAddr: '127.0.0.1', serverPort: frpsPort, remotePort, token };
}

/** 空的临时目录（"frpc.exe 不在"）。 */
export function emptyBinaryDir(): string {
  const dir = path.join(makeTempDir('frpbin'), 'frp');
  mkdirSync(dir);
  return dir;
}

// ---- 经 frps 进来的连接 ----

/** 连 127.0.0.1:port 并做 TLS 握手（servername localhost、只信任 ca）；localAddress 给了就绑在它上面。 */
export function tlsConnect(port: number, ca: string, localAddress?: string): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host: '127.0.0.1', port, ca, servername: 'localhost', ...(localAddress !== undefined ? { localAddress } : {}) });
    // 握手之后的错误（对端断开）由调用方按关闭处理，不让它变成未处理的错误
    sock.on('error', () => undefined);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`127.0.0.1:${port} 上的 TLS 握手在 ${HANDSHAKE_DEADLINE_MS} 毫秒内没有完成`));
    }, HANDSHAKE_DEADLINE_MS);
    sock.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** 经 frps 的对外端口登录子账号。 */
export async function loginViaFrps(m: TestManager, remotePort: number, username: string, password: string, localAddress?: string): Promise<{ status: number; json: any }> {
  const sock = await tlsConnect(remotePort, m.ca, localAddress);
  return jsonOverTls(sock, 'POST', '/client/api/login', { username, password }, REQUEST_DEADLINE_MS);
}
