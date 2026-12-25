// client-package 场景测试共用的工具（不是测试文件）：假构建脚本、读 zip、起带 clientPackage 选项的测试管理端、
// 后台安装包接口的读写和等任务结束。只依赖 Node、测试脚手架和 client-package/ 下的接口文件（常量、类型），不依赖实现。
//
// 约定（p3b-vm-access tasks.md 19 交给主代理接线时保证）：
// - StartManagerOptions.clientPackage?: ClientPackageOptions（{buildScript?, electronDistDir?}），startTestManager({clientPackage})
//   原样透传；ManagerApp.clientPackage 是 ClientPackageBuilder；管理端启动时调 start()，关闭时 close()；
// - 后台路由 GET /admin/api/client-package、POST /admin/api/client-package/build、GET /admin/api/client-package/download；
// - 管理审计动作 client_package.build，target {type:'infra', id:'client-package'}，actor 是点"生成"的管理员，detail 里有 url。
//
// 假构建脚本：管理端以 process.execPath [buildScript, '--connection', <连接文件>, '--out', <输出目录>] 起它（cwd 是仓库根目录）。
// 每次被起来时先把 argv、cwd、PID 和连接文件原文记进 <测试目录>/runs/run-<序号>-<PID>.json（先写临时文件再 renameSync），
// 再按生成时写死的模式序列里的第 <序号> 个（序号是之前已有的记录数，超出时用最后一个）行事：
//   ok   在输出目录里写一个 stored zip（resources/deepsea-connection.json 是连接文件原文，另有 DeepSea.exe、deepsea-test-run.txt），以 0 退出；
//   fail 打印 30 行带编号的输出（01–25 在 stdout，隔一会儿 26–30 在 stderr，末尾一个空行），以 1 退出；
//   hold 等 <测试目录>/release 出现再按 ok 完成；自己带期限，超时以 3 退出。
// 参数形状不是正好 --connection <文件> --out <目录> 四个时，记下之后以 2 退出。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';
import { expect } from 'vitest';
import type { ClientPackageBuilder, ClientPackageOptions, ClientPackageStatus } from '../../../src/client-package/builder.ts';
import { CLIENT_PACKAGE_DIR } from '../../../src/client-package/builder.ts';
import { CA_CERT_FILE } from '../../../src/data-dir.ts';
import { makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, AdminHttpResponse, TestManager, TestManagerOptions } from '../../../../packages/test-kit/src/index.ts';
import { sleep } from '../helpers.ts';

/** 仓库根目录（管理端起打包子进程的 cwd）。 */
export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../../', import.meta.url)));
/** client/package.json 的 version（包的使用端版本）。 */
export const CLIENT_VERSION = (JSON.parse(readFileSync(path.join(REPO_ROOT, 'client', 'package.json'), 'utf8')) as { version: string }).version;

export const PKG_PATH = '/admin/api/client-package';
export const BUILD_PATH = '/admin/api/client-package/build';
export const DOWNLOAD_PATH = '/admin/api/client-package/download';

/** 假的 frp token（PUT public-entry 用）。 */
export const FAKE_FRP_TOKEN = 'deepsea-test-frp-token-pkg-0123456789';
export const SUB_PASSWORD = 'deepsea-test-pass-pkg-1';

/** 经测试管理端的用例的期限：起管理端（生成 CA 和入口证书）、后台登录（scrypt）、起一两次 node 子进程。 */
export const MANAGER_TEST_MS = 40_000;
/** 等一次生成结束（起一个 node 子进程写个小 zip；宿主机忙时 node 启动要几秒）。本层的期限，比用例期限短。 */
export const BUILD_WAIT_MS = 15_000;
/** 等假构建脚本被起来（写出 argv 记录）。 */
export const SPAWN_WAIT_MS = 15_000;
/** hold 模式的假脚本自己等 release 文件的期限（超时以 3 退出，免得留下进程）。 */
export const HOLD_SCRIPT_MS = 25_000;
const POLL_MS = 20;

/** 轮询直到 pred 返回非 undefined 的值；超过 timeoutMs 报错（带 what 和 describe 的现状）。 */
export async function waitFor<T>(pred: () => T | undefined, what: string, describe: () => string = () => '', timeoutMs = BUILD_WAIT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = pred();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`没有等到：${what}（${timeoutMs} 毫秒内）${describe()}`);
    await sleep(POLL_MS);
  }
}

// ---- 假构建脚本 ----

export type FakeMode = 'ok' | 'fail' | 'hold';

/** 假脚本一次运行的记录。 */
export interface RunRecord {
  index: number;
  pid: number;
  argv: string[];
  cwd: string;
  /** 模式（按序号取的）。 */
  mode: FakeMode;
  /** --connection 指的文件的原文；参数不对或文件读不了时 null。 */
  connection: string | null;
}

export interface FakeBuild {
  /** 测试目录（makeTempDir 建的）。 */
  dir: string;
  /** 交给 clientPackage.buildScript 的脚本路径。 */
  script: string;
  /** 空的"Electron 已下载"目录（交给 clientPackage.electronDistDir）。 */
  electronDistDir: string;
  /** 放行 hold 模式的脚本。 */
  release(): void;
  /** 到目前为止的运行记录，按序号。 */
  runs(): RunRecord[];
  /** 等到至少 n 条运行记录。 */
  waitRuns(n: number, timeoutMs?: number): Promise<RunRecord[]>;
}

/** fail 模式打印的第 i 行（1–30）。 */
export function failLine(i: number): string {
  return `deepsea-test-build-line-${String(i).padStart(2, '0')}`;
}
export const FAIL_LINE_COUNT = 30;

function fakeScriptSource(modes: readonly FakeMode[], dir: string): string {
  // 生成时把模式和目录写死进脚本；脚本只用 Node 自带的模块
  return `// deepsea-test 假构建脚本（client-package 场景测试生成）
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { crc32 } from 'node:zlib';

const MODES = ${JSON.stringify(modes)};
const DIR = ${JSON.stringify(dir)};
const HOLD_MS = ${HOLD_SCRIPT_MS};
const runsDir = path.join(DIR, 'runs');
mkdirSync(runsDir, { recursive: true });
const index = readdirSync(runsDir).filter((n) => n.endsWith('.json')).length;
const mode = MODES[Math.min(index, MODES.length - 1)];
const argv = process.argv.slice(2);
const shapeOk = argv.length === 4 && argv[0] === '--connection' && argv[2] === '--out';
let connection = null;
if (shapeOk) {
  try {
    connection = readFileSync(argv[1], 'utf8');
  } catch {
    connection = null;
  }
}
const record = { index, pid: process.pid, argv, cwd: process.cwd(), mode, connection };
const name = 'run-' + String(index).padStart(2, '0') + '-' + process.pid + '.json';
const tmp = path.join(DIR, '.tmp-' + name);
writeFileSync(tmp, JSON.stringify(record));
renameSync(tmp, path.join(runsDir, name));
if (!shapeOk) {
  process.exitCode = 2;
} else {
  setImmediate(main);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function writePackage() {
  const out = argv[3];
  mkdirSync(out, { recursive: true });
  const entries = [
    ['DeepSea.exe', Buffer.from('MZ deepsea-test-fake-exe', 'utf8')],
    ['deepsea-test-run.txt', Buffer.from('deepsea-test-run-' + index, 'utf8')],
  ];
  if (connection !== null) entries.push(['resources/deepsea-connection.json', Buffer.from(connection, 'utf8')]);
  const tmpZip = path.join(out, '.deepsea-test-partial');
  writeFileSync(tmpZip, zip(entries));
  renameSync(tmpZip, path.join(out, 'DeepSea-deepsea-test-fake.zip'));
}

async function main() {
  if (mode === 'fail') {
    for (let i = 1; i <= 25; i++) writeSync(1, 'deepsea-test-build-line-' + String(i).padStart(2, '0') + '\\n');
    // 隔一会儿再写 stderr，管理端合起来收时先后是确定的
    await sleep(300);
    for (let i = 26; i <= 30; i++) writeSync(2, 'deepsea-test-build-line-' + String(i).padStart(2, '0') + '\\n');
    writeSync(2, '\\n');
    await sleep(300);
    process.exitCode = 1;
    return;
  }
  if (mode === 'hold') {
    const deadline = Date.now() + HOLD_MS;
    while (!existsSync(path.join(DIR, 'release'))) {
      if (Date.now() > deadline) {
        process.exitCode = 3;
        return;
      }
      await sleep(20);
    }
  }
  writePackage();
  process.exitCode = 0;
}
`;
}

/** 在一个新的 makeTempDir 目录里写出假构建脚本（模式序列见文件头）和一个空的 Electron 目录。 */
export function makeFakeBuild(modes: readonly FakeMode[] = ['ok']): FakeBuild {
  const dir = makeTempDir('pkgbuild');
  const script = path.join(dir, 'fake-build.mjs');
  writeFileSync(script, fakeScriptSource(modes, dir));
  const electronDistDir = path.join(dir, 'electron-dist');
  mkdirSync(electronDistDir);
  const runsDir = path.join(dir, 'runs');
  const runs = (): RunRecord[] =>
    existsSync(runsDir)
      ? readdirSync(runsDir)
          .filter((n) => n.endsWith('.json'))
          .sort()
          .map((n) => JSON.parse(readFileSync(path.join(runsDir, n), 'utf8')) as RunRecord)
      : [];
  return {
    dir,
    script,
    electronDistDir,
    release() {
      const tmp = path.join(dir, '.tmp-release');
      writeFileSync(tmp, 'go');
      renameSync(tmp, path.join(dir, 'release'));
    },
    runs,
    waitRuns(n, timeoutMs = SPAWN_WAIT_MS) {
      return waitFor(
        () => {
          const r = runs();
          return r.length >= n ? r : undefined;
        },
        `假构建脚本被起来 ${n} 次`,
        () => `；现在 ${runs().length} 次`,
        timeoutMs,
      );
    },
  };
}

// ---- 读 zip ----

export interface ZipEntry {
  name: string;
  data: Buffer;
}

/** 按中央目录读 zip（stored 和 deflate 两种），校验 CRC。格式不对时抛错。 */
export function readZip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是 zip：找不到中央目录结尾');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`zip 中央目录第 ${k} 项的签名不对`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`zip 项 ${name} 的本地头签名不对`);
    const start = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const raw = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`zip 项 ${name} 的压缩方法 ${method} 不认识`);
    if (data.length !== size) throw new Error(`zip 项 ${name} 的大小不对`);
    if (crc32(data) >>> 0 !== crc) throw new Error(`zip 项 ${name} 的 CRC 不对`);
    out.push({ name, data });
  }
  return out;
}

/** 按名字取 zip 项（名字里的 \ 当 / 比较）。 */
export function zipEntry(entries: readonly ZipEntry[], name: string): ZipEntry | undefined {
  return entries.find((e) => e.name.replace(/\\/g, '/') === name);
}

// ---- 管理端 ----

/** startTestManager 加上 clientPackage 选项（test-kit 还没有这个选项时类型上也能写）。 */
export function startPkgManager(opts: TestManagerOptions & { clientPackage?: ClientPackageOptions } = {}): Promise<TestManager> {
  return startTestManager(opts);
}

/** 用假构建起管理端：buildScript、electronDistDir 用 fake 的，另给 publicEntry.binaryDir 一个空目录（不起 frpc）。 */
export function startWithFake(fake: FakeBuild, extra: TestManagerOptions & { clientPackage?: ClientPackageOptions } = {}): Promise<TestManager> {
  const binaryDir = path.join(fake.dir, 'frp-bin');
  mkdirSync(binaryDir, { recursive: true });
  return startPkgManager({
    publicEntry: { binaryDir },
    ...extra,
    clientPackage: { buildScript: fake.script, electronDistDir: fake.electronDistDir, ...extra.clientPackage },
  });
}

/** tm.app.clientPackage；还没接进 startManager 时抛错（测试因此失败，而不是空过）。 */
export function builderOf(m: TestManager): ClientPackageBuilder {
  const b = (m.app as unknown as { clientPackage?: ClientPackageBuilder }).clientPackage;
  if (b === undefined || b === null) throw new Error('tm.app.clientPackage 不存在：安装包生成还没有接进 startManager');
  return b;
}

export function pkgDir(m: TestManager): string {
  return path.join(m.dir, CLIENT_PACKAGE_DIR);
}

/** <数据目录>/client-package 下的条目名（不在时为空）。 */
export function pkgEntries(m: TestManager): string[] {
  const d = pkgDir(m);
  return existsSync(d) ? readdirSync(d).sort() : [];
}

export async function getPkg(s: AdminClient): Promise<ClientPackageStatus> {
  const res = await s.get(PKG_PATH);
  expect(res.status, `GET ${PKG_PATH}：${res.text.slice(0, 300)}`).toBe(200);
  return res.body as ClientPackageStatus;
}

export function postBuild(s: AdminClient): Promise<AdminHttpResponse> {
  return s.post(BUILD_PATH);
}

/** POST build，要求 202。 */
export async function mustBuild(s: AdminClient): Promise<void> {
  const res = await postBuild(s);
  expect(res.status, `POST ${BUILD_PATH}：${res.text.slice(0, 300)}`).toBe(202);
}

/** 等进程内的任务结束（builder.idle，带期限），再读一次 GET，要求不在 building。 */
export async function waitBuilt(m: TestManager, s: AdminClient, timeoutMs = BUILD_WAIT_MS): Promise<ClientPackageStatus> {
  const b = builderOf(m);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const r = await Promise.race([b.idle().then(() => 'idle' as const), timeout]);
  clearTimeout(timer);
  if (r === 'timeout') throw new Error(`生成任务 ${timeoutMs} 毫秒内没有结束；status：${JSON.stringify(b.status())}`);
  const st = await getPkg(s);
  expect(st.state, JSON.stringify(st)).not.toBe('building');
  return st;
}

/** 生成并等成功，返回状态（current 不为 null）。 */
export async function buildOk(m: TestManager, s: AdminClient): Promise<ClientPackageStatus & { current: NonNullable<ClientPackageStatus['current']> }> {
  await mustBuild(s);
  const st = await waitBuilt(m, s);
  expect(st.state, JSON.stringify(st)).toBe('succeeded');
  expect(st.current, JSON.stringify(st)).not.toBeNull();
  return st as ClientPackageStatus & { current: NonNullable<ClientPackageStatus['current']> };
}

/** 启用公网入口（frps 地址 frps.example.com、对外端口 remotePort），要求 200。 */
export async function enablePublicEntry(s: AdminClient, remotePort = 18444, token = FAKE_FRP_TOKEN): Promise<void> {
  const res = await s.put('/admin/api/public-entry', { enabled: true, serverAddr: 'frps.example.com', serverPort: 7000, remotePort, token });
  expect(res.status, `PUT public-entry：${res.text.slice(0, 300)}`).toBe(200);
}

/** 设使用端入口的主机名，要求 200。 */
export async function setClientHostnames(s: AdminClient, hostnames: string[]): Promise<void> {
  const res = await s.put('/admin/api/settings', { 'clientEntry.hostnames': hostnames });
  expect(res.status, `PUT settings：${res.text.slice(0, 300)}`).toBe(200);
}

/** 数据目录 ca.crt 里的证书块（含 BEGIN、END 两行），按出现的顺序。 */
export function caCertBlocks(m: TestManager): string[] {
  const text = readFileSync(path.join(m.dir, CA_CERT_FILE), 'utf8');
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
}

/** 连接文件应有的 caPem：证书块用 \n 连起来、末尾一个 \n（connection.ts 的约定）。 */
export function expectedCaPem(m: TestManager): string {
  return `${caCertBlocks(m).join('\n')}\n`;
}

/** 向后台发 GET，收原始字节（test-kit 的 text 是 utf8 解码，会坏字节）。 */
export function rawGet(m: TestManager, urlPath: string, cookie?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const port = m.app.admin.port;
  const headers: Record<string, string> = { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-deepsea-admin': '1' };
  if (cookie !== undefined) headers.cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: urlPath, headers, setHost: false, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** 私钥文件里的正文行：非空、不是 -----BEGIN/END 行。 */
export function keyBodyLines(m: TestManager, files: readonly string[]): string[] {
  return files.flatMap((f) =>
    readFileSync(path.join(m.dir, f), 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('-----')),
  );
}

/** 在 buf 里找到的秘密（UTF-8 或 UTF-16LE），失败说明里只报序号和长度，不报原文。 */
export function leakedSecrets(buf: Buffer, secrets: readonly string[]): string[] {
  return secrets.flatMap((s, i) => (buf.includes(Buffer.from(s, 'utf8')) || buf.includes(Buffer.from(s, 'utf16le')) ? [`第 ${i} 项（长 ${s.length}）`] : []));
}

/** 运行记录的参数形状：正好 --connection <文件> --out <目录>，两者都在 <数据目录>/client-package/.tmp-* 下的同一个临时目录里。 */
export function expectRunArgs(m: TestManager, run: RunRecord): { connectionFile: string; outDir: string; tempDir: string } {
  expect(run.argv.length, JSON.stringify(run.argv)).toBe(4);
  expect(run.argv[0]).toBe('--connection');
  expect(run.argv[2]).toBe('--out');
  const connectionFile = run.argv[1]!;
  const outDir = run.argv[3]!;
  expect(path.isAbsolute(connectionFile), connectionFile).toBe(true);
  expect(path.isAbsolute(outDir), outDir).toBe(true);
  const relConn = path.relative(pkgDir(m), connectionFile).split(path.sep);
  const relOut = path.relative(pkgDir(m), outDir).split(path.sep);
  expect(relConn[0]?.startsWith('.tmp-'), `连接文件 ${connectionFile} 应在 ${pkgDir(m)}${path.sep}.tmp-* 下`).toBe(true);
  expect(relOut[0], `输出目录 ${outDir} 应和连接文件在同一个临时目录下`).toBe(relConn[0]);
  expect(relOut.length, outDir).toBeGreaterThan(1);
  // cwd 是仓库根目录（Windows 上盘符大小写可能不同）
  expect(path.resolve(run.cwd).toLowerCase()).toBe(REPO_ROOT.toLowerCase());
  return { connectionFile, outDir, tempDir: path.join(pkgDir(m), relConn[0]!) };
}
