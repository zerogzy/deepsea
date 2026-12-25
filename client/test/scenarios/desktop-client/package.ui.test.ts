// 场景测试（界面层）：desktop-client「便携版」，以及 tasks 15.0 的安全项 T7（p1c design.md 决策 13、14）。
// 放在界面层：要跑真正的打包（构建 + electron-builder 出 Windows x64 zip），只在 Windows 上跑；界面层只在 Windows 上收集、串行跑。
// 打包本身慢（构建、electron-builder、写图标），不受界面层单个用例 10 秒的预算和 60 秒的超时限制：
// 打包放在 beforeAll 里只跑一次，期限 DIST_TIMEOUT_MS；两个用例都检查这一次的产物。
//
// 造数据和检查：
// - 运行 `node client/scripts/dist.mts --out <dir>`，dir 是 deepsea-test- 前缀的临时目录（tasks 15.0 定的接口）；
// - zip 用 Windows 自带的 tar（%SystemRoot%\System32\tar.exe，bsdtar，能解 zip）解到另一个临时目录，不用 Git 带的 GNU tar；
// - exe 的图标：用 resedit 读出 exe 的第一个图标组（应用图标）里的各个图标，和 client/build/icon.ico 里的各个图标比较：
//   两边都按 resedit 的方式取出每个图标的数据（PNG 原样、BMP 重新生成），排序后逐个相同；
// - 产品名：exe 的版本信息里的 ProductName，以及 asar 里 package.json 的 productName，都是 DeepSea；
// - asar：格式简单（头部是 Chromium pickle 包着的 JSON 目录），这里自己解析，不加依赖；
//   在 out/ 下的主进程和 preload 的 bundle（out/*.js）里搜规格列出的标识符。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, expect, test } from 'vitest';
import { makeTempDir, spawnTracked } from '../../../../packages/test-kit/src/index.ts';
import { CLIENT_ROOT } from '../../ui-kit/index.ts';

/** 打包的期限：构建加 electron-builder，比界面层的 60 秒长得多。 */
const DIST_TIMEOUT_MS = 600_000;
const REPO_ROOT = path.resolve(CLIENT_ROOT, '..');
const DIST_SCRIPT = path.join(CLIENT_ROOT, 'scripts', 'dist.mts');
const ICON = path.join(CLIENT_ROOT, 'build', 'icon.ico');
const SYSTEM_TAR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const PRODUCT_NAME = 'DeepSea';
/** 规格「不调写注册表的接口」列出的标识符。 */
const FORBIDDEN = ['setLoginItemSettings', 'setAsDefaultProtocolClient', 'writeShortcutLink', 'setJumpList', 'setUserTasks', 'HKEY_', 'HKCU', 'HKLM', 'reg.exe', 'regedit', 'winreg'];

interface DistResult {
  outDir: string;
  /** 输出目录里的 zip。 */
  zips: string[];
  /** 解开 zip 的目录。 */
  unpacked: string;
}

let dist: DistResult | undefined;
let distError: Error | undefined;

/** 跑打包命令，等它退出；非 0 退出时带上输出报错。 */
async function runDist(outDir: string): Promise<void> {
  const child = spawnTracked(process.execPath, [DIST_SCRIPT, '--out', outDir], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const output: Buffer[] = [];
  child.stdout?.on('data', (c: Buffer) => output.push(c));
  child.stderr?.on('data', (c: Buffer) => output.push(c));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (c) => resolve(c));
  });
  if (code !== 0) throw new Error(`打包命令以 ${code} 退出：\n${Buffer.concat(output).toString('utf8').slice(-4000)}`);
}

beforeAll(async () => {
  try {
    const outDir = makeTempDir('dist');
    await runDist(outDir);
    const zips = readdirSync(outDir)
      .filter((n) => n.toLowerCase().endsWith('.zip') && statSync(path.join(outDir, n)).isFile())
      .map((n) => path.join(outDir, n));
    const unpacked = makeTempDir('distzip');
    if (zips.length === 1) execFileSync(SYSTEM_TAR, ['-xf', zips[0]!, '-C', unpacked], { windowsHide: true, stdio: 'pipe' });
    dist = { outDir, zips, unpacked };
  } catch (err) {
    // 在用例里报出来（beforeAll 的错误只会让用例被跳过，看不出原因）
    distError = err as Error;
  }
}, DIST_TIMEOUT_MS);

/** 打包的结果；打包失败时用例在这里失败，带上原因。 */
function distResult(): DistResult {
  if (distError !== undefined) throw distError;
  if (dist === undefined) throw new Error('打包没有运行');
  return dist;
}

// ---------- 图标 ----------

type IconData = { isRaw(): boolean; bin?: ArrayBuffer; generate?(): ArrayBuffer };
type ResourceEntries = unknown[];

/**
 * 用到的 resedit 接口。不静态导入 resedit 的类型：它的 d.ts 带 `/// <reference lib="dom">`，
 * 会把 DOM 的类型带进整个工程，和 manager 里 node:crypto 的类型冲突（tsc 报错）。
 */
interface ResEditModule {
  NtExecutable: { from(bin: Buffer, options: { ignoreCert: boolean }): unknown };
  NtExecutableResource: { from(exe: unknown): { entries: ResourceEntries } };
  Data: { IconFile: { from(bin: Buffer): { icons: Array<{ data: IconData }> } } };
  Resource: {
    IconGroupEntry: { fromEntries(entries: ResourceEntries): Array<{ getIconItemsFromEntries(entries: ResourceEntries): IconData[] }> };
    VersionInfo: {
      fromEntries(entries: ResourceEntries): Array<{
        getAllLanguagesForStringValues(): unknown[];
        getStringValues(lang: unknown): Record<string, string | undefined>;
      }>;
    };
  };
}

/** client 的 devDependency resedit（按 client/package.json 解析）。 */
async function loadResEdit(): Promise<ResEditModule> {
  const specifier = 'resedit';
  return (await import(/* @vite-ignore */ specifier)) as ResEditModule;
}

/** resedit 的图标数据统一成字节：PNG（RawIconItem）原样，BMP（IconItem）重新生成。 */
function iconBytes(item: IconData): Buffer {
  if (item.isRaw()) return Buffer.from(item.bin!);
  return Buffer.from(item.generate!());
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

/** exe 的第一个图标组（应用图标）里的各个图标，和产品名。 */
function exeResources(ResEdit: ResEditModule, exePath: string): { icons: string[]; productNames: string[] } {
  const exe = ResEdit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);
  const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  expect(groups.length, 'exe 里没有图标组').toBeGreaterThan(0);
  const icons = groups[0]!.getIconItemsFromEntries(res.entries).map((i) => sha256(iconBytes(i)));
  const productNames: string[] = [];
  for (const vi of ResEdit.Resource.VersionInfo.fromEntries(res.entries)) {
    for (const lang of vi.getAllLanguagesForStringValues()) {
      const name = vi.getStringValues(lang).ProductName;
      if (name !== undefined) productNames.push(name);
    }
  }
  return { icons, productNames };
}

// ---------- asar ----------

interface AsarFile {
  size: number;
  offset?: string;
  unpacked?: boolean;
}
interface AsarDir {
  files: Record<string, AsarFile | AsarDir>;
}

/** 解析 asar：头部是 pickle（4 字节长度 + 头部 pickle 的长度），头部 pickle 里是 4 字节长度 + 4 字节字符串长度 + JSON。 */
function readAsar(file: string): { read(rel: string): Buffer; list(): string[] } {
  const buf = readFileSync(file);
  expect(buf.readUInt32LE(0), 'asar 的头部格式不对').toBe(4);
  const headerSize = buf.readUInt32LE(4);
  const jsonLen = buf.readUInt32LE(12);
  const header = JSON.parse(buf.toString('utf8', 16, 16 + jsonLen)) as AsarDir;
  const base = 8 + headerSize;
  const unpackedDir = `${file}.unpacked`;
  const entries = new Map<string, AsarFile>();
  const walk = (dir: AsarDir, prefix: string): void => {
    for (const [name, e] of Object.entries(dir.files)) {
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if ('files' in e) walk(e, rel);
      else entries.set(rel, e);
    }
  };
  walk(header, '');
  return {
    list: () => [...entries.keys()],
    read(rel) {
      const e = entries.get(rel);
      if (e === undefined) throw new Error(`asar 里没有 ${rel}`);
      if (e.unpacked === true) return readFileSync(path.join(unpackedDir, ...rel.split('/')));
      const start = base + Number(e.offset);
      return buf.subarray(start, start + e.size);
    },
  };
}

// ---------- 便携版 ----------

test('便携版 / 打包产物', async () => {
  const { zips, unpacked } = distResult();
  // 输出目录里有一个 zip，里面（解压后的根目录）有 DeepSea.exe
  expect(zips.length, `输出目录里的 zip：${JSON.stringify(zips)}`).toBe(1);
  const exePath = path.join(unpacked, `${PRODUCT_NAME}.exe`);
  expect(existsSync(exePath), `zip 的根目录里没有 ${PRODUCT_NAME}.exe：${JSON.stringify(readdirSync(unpacked))}`).toBe(true);

  // exe 的图标资源和 client/build/icon.ico 里的图标相同
  const ResEdit = await loadResEdit();
  const ico = ResEdit.Data.IconFile.from(readFileSync(ICON));
  const want = ico.icons.map((i) => sha256(iconBytes(i.data))).sort();
  expect(want.length).toBeGreaterThan(0);
  const { icons, productNames } = exeResources(ResEdit, exePath);
  expect([...icons].sort(), 'exe 的应用图标和 icon.ico 不同').toEqual(want);

  // 产品名为 DeepSea：exe 的版本信息和应用的 package.json
  expect(productNames.length, 'exe 的版本信息里没有 ProductName').toBeGreaterThan(0);
  for (const name of productNames) expect(name).toBe(PRODUCT_NAME);
  const asar = readAsar(path.join(unpacked, 'resources', 'app.asar'));
  const pkg = JSON.parse(asar.read('package.json').toString('utf8')) as { productName?: string };
  expect(pkg.productName).toBe(PRODUCT_NAME);
});

test('便携版 / 不调写注册表的接口', async () => {
  const { unpacked } = distResult();
  const asar = readAsar(path.join(unpacked, 'resources', 'app.asar'));
  const bundles = asar.list().filter((rel) => /^out\/[^/]+\.js$/.test(rel));
  // 前提：主进程和 preload 的 bundle 都在
  expect(bundles).toContain('out/main.js');
  expect(bundles).toContain('out/preload.js');
  const found: string[] = [];
  for (const rel of bundles) {
    const text = asar.read(rel).toString('utf8');
    // 前提：读出来的是 bundle 本身（不是空文件或别的东西）
    expect(text.length, `${rel} 是空的`).toBeGreaterThan(0);
    for (const id of FORBIDDEN) if (text.includes(id)) found.push(`${rel}: ${id}`);
  }
  expect(found).toEqual([]);
});
