// 场景测试：vm-image / 下载的安装介质和运行时先校验哈希、镜像按构建输入的内容哈希命名和缓存
// 依据：openspec/changes/p3a-vm-infra/specs/vm-image/spec.md
//       「下载的安装介质和运行时先校验哈希」（下载的 ISO 哈希不对、缓存里的文件被改过、缓存里的文件正确）、
//       「镜像按构建输入的内容哈希命名和缓存」（输入不变、中转端代码变了、镜像是只读的）；
//       design.md 决策 7（缓存目录布局：downloads/ 放下载的文件，产物 `<kind>-<16 位十六进制哈希>.vhdx`，
//       旁边是清单；产物建好后设只读；claude 版本不算进哈希，记在清单里）。
//
// 单元层，全部注入，不碰网络和 Hyper-V：
// - download：假下载函数，记录每次调用，按测试设定往 dest 写内容；
// - stageRunner：假的，记录收到的每个 StageSpec，往 outputDisk 写占位内容，返回 markers。
//   "没有建出 / 启动任何 Hyper-V VM"就是断言它一次也没被调用；
// - hypervDir：临时目录，五个子目录里各放一两个随便写的文件，不依赖仓库里真正的模板；
// - agentPackage：返回一组固定的 TarEntry，"中转端代码变了"就换一份内容；
// - items：测试自己的 ISO 和 Node 包，sha256 是给定内容的哈希。
// 规格写的是"构建以非 0 退出"，这里在函数层断言 rejects；命令行入口的退出码在第 8 组测。
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { buildImages } from '../../../src/hyperv/image/build.ts';
import type { BuildImagesOptions, BuiltImage, ImageKind, ImageManifest, StageRunner, StageSpec } from '../../../src/hyperv/image/build.ts';
import { ImageInputError } from '../../../src/hyperv/image/download.ts';
import type { Downloader } from '../../../src/hyperv/image/download.ts';
import type { DownloadItem } from '../../../src/hyperv/image/inputs.ts';
import type { TarEntry } from '../../../src/hyperv/image/tar.ts';

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const ISO_NAME = 'ubuntu-test.iso';
const NODE_NAME = 'node-test.tar.xz';
const ISO_URL = 'https://example.invalid/ubuntu-test.iso';
const NODE_URL = 'https://example.invalid/node-test.tar.xz';

/** 正确的内容：items 里的 sha256 就是它们的哈希。 */
const ISO_GOOD = Buffer.from('deepsea-test 假的 Ubuntu ISO 内容\n');
const NODE_GOOD = Buffer.from('deepsea-test 假的 Node 二进制包内容\n');
/** 和写死的哈希对不上的内容。 */
const ISO_BAD = Buffer.from('deepsea-test 被篡改的 ISO\n');
const NODE_BAD = Buffer.from('deepsea-test 被篡改的 Node 包\n');

const ITEMS: { ubuntuIso: DownloadItem; node: DownloadItem } = {
  ubuntuIso: { name: ISO_NAME, url: ISO_URL, sha256: sha256(ISO_GOOD) },
  node: { name: NODE_NAME, url: NODE_URL, sha256: sha256(NODE_GOOD) },
};

const CLAUDE_VERSION = '2.1.999 (Claude Code)';
const NODE_VERSION = 'v24.24.0';
/** provisioning 脚本往串口写的清单行（去掉 `DEEPSEA-BUILD ` 前缀后的样子）。p3b 起要带 autoUpdatesChannel（vm-image「claude 走 stable 通道」）。 */
const MANIFEST_MARKER = `manifest ${JSON.stringify({ claudeVersion: CLAUDE_VERSION, nodeVersion: NODE_VERSION, autoUpdatesChannel: 'stable' })}`;

const AGENT_V1: TarEntry[] = [
  { path: 'agent/package.json', data: Buffer.from('{"name":"@deepsea/agent"}') },
  { path: 'agent/src/main.ts', data: Buffer.from('v1') },
];
const AGENT_V2: TarEntry[] = [
  { path: 'agent/package.json', data: Buffer.from('{"name":"@deepsea/agent"}') },
  { path: 'agent/src/main.ts', data: Buffer.from('v2') },
];

const IMAGE_NAME_RE = /^(base|agent|router)-[0-9a-f]{16}\.vhdx$/;

interface DownloadCall {
  url: string;
  dest: string;
}

/** 假下载：记录调用，按 url 从 contents 取内容写到 dest。没设定的 url 抛错。 */
function fakeDownloader(contents: Map<string, Buffer>, calls: DownloadCall[]): Downloader {
  return async (url, dest) => {
    calls.push({ url, dest });
    const data = contents.get(url);
    if (data === undefined) throw new Error(`假下载：没有设定 ${url} 的内容`);
    writeFileSync(dest, data);
  };
}

/** 假阶段执行：记录 StageSpec，往 outputDisk 写占位内容，返回 markers。 */
function fakeStageRunner(specs: StageSpec[]): StageRunner {
  return async (spec) => {
    specs.push({ ...spec, dvds: [...spec.dvds] });
    writeFileSync(spec.outputDisk, Buffer.from(`deepsea-test 占位盘 ${spec.kind}\n`));
    const markers: string[] = [];
    if (spec.kind === 'agent') markers.push(MANIFEST_MARKER);
    // doneMarker 是否带 `DEEPSEA-BUILD ` 前缀接口里没写明（见回复里的歧义）：两种都给。
    markers.push(spec.doneMarker);
    const prefix = 'DEEPSEA-BUILD ';
    if (spec.doneMarker.startsWith(prefix)) markers.push(spec.doneMarker.slice(prefix.length));
    return { markers };
  };
}

/** 建一个假的 manager/hyperv 目录：五个子目录，各放一两个文件。 */
function makeHypervDir(): string {
  const dir = makeTempDir('vmimage-hyperv');
  const files: Record<string, string> = {
    'autoinstall/user-data': '#cloud-config\n# deepsea-test autoinstall\n',
    'autoinstall/meta-data': '',
    'provision/agent/provision.sh': '#!/bin/bash\necho deepsea-test agent\n',
    'provision/router/provision.sh': '#!/bin/bash\necho deepsea-test router\n',
    'guest/agent/deepsea-agent.service': '[Unit]\nDescription=deepsea-test\n',
    'guest/router/deepsea-router.sh': '#!/bin/bash\necho deepsea-test router guest\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

/** 递归列出 dir 下的全部普通文件（跳过符号链接）。 */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

/** 把测试自己建的目录下的文件改回可写，交给临时目录的清理。 */
function makeWritable(dir: string): void {
  for (const f of listFiles(dir)) {
    try {
      chmodSync(f, 0o644);
    } catch {
      // 已经不在了，跳过。
    }
  }
}

let cacheDir = '';
let hypervDir = '';
let downloadCalls: DownloadCall[] = [];
let stageSpecs: StageSpec[] = [];
let contents = new Map<string, Buffer>();
let agentPackage: TarEntry[] = AGENT_V1;

beforeEach(() => {
  cacheDir = makeTempDir('vmimage-cache');
  hypervDir = makeHypervDir();
  downloadCalls = [];
  stageSpecs = [];
  contents = new Map([
    [ISO_URL, ISO_GOOD],
    [NODE_URL, NODE_GOOD],
  ]);
  agentPackage = AGENT_V1;
});

afterEach(() => {
  makeWritable(cacheDir);
});

function options(extra: Partial<BuildImagesOptions> = {}): BuildImagesOptions {
  return {
    cacheDir,
    items: ITEMS,
    download: fakeDownloader(contents, downloadCalls),
    stageRunner: fakeStageRunner(stageSpecs),
    hypervDir,
    agentPackage: async () => agentPackage,
    buildVmName: (kind, hash) => `deepsea-test-build-${kind}-${hash}`,
    ...extra,
  };
}

function downloadsDir(): string {
  return path.join(cacheDir, 'downloads');
}

/** 预先往缓存的 downloads/ 放文件。 */
function preload(name: string, data: Buffer): void {
  mkdirSync(downloadsDir(), { recursive: true });
  writeFileSync(path.join(downloadsDir(), name), data);
}

function mustGet(result: Record<ImageKind, BuiltImage | undefined>, kind: ImageKind): BuiltImage {
  const img = result[kind];
  expect(img, `应返回 ${kind} 产物`).toBeDefined();
  return img!;
}

/** cacheDir 下名字以 name 开头的文件（包括 .part 这类半截临时文件），递归查。 */
function filesNamedLike(name: string): string[] {
  return listFiles(cacheDir).filter((f) => path.basename(f).startsWith(name));
}

describe('vm-image / 下载的安装介质和运行时先校验哈希 / 下载的 ISO 哈希不对', () => {
  test('构建以 ImageInputError 失败，信息里有 ISO 文件名；缓存里没有这个文件；没有启动构建 VM', async () => {
    contents.set(ISO_URL, ISO_BAD);
    const err = await buildImages(options()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err, '构建应失败').toBeInstanceOf(ImageInputError);
    expect((err as Error).message).toContain(ISO_NAME);
    // 确实去下载了 ISO（否则"缓存里没有"不说明问题）。
    expect(downloadCalls.some((c) => c.url === ISO_URL)).toBe(true);
    expect(filesNamedLike(ISO_NAME), '缓存目录里不应留下 ISO 或它的半截临时文件').toEqual([]);
    expect(stageSpecs, '不应启动构建 VM').toEqual([]);
  });
});

describe('vm-image / 下载的安装介质和运行时先校验哈希 / 缓存里的文件被改过', () => {
  test('缓存里的 Node 包哈希不对：重新下载 Node（不下 ISO），之后构建继续', async () => {
    preload(ISO_NAME, ISO_GOOD);
    preload(NODE_NAME, NODE_BAD);
    // 先确认前提：缓存里的 Node 包确实和写死的哈希对不上。
    expect(sha256(readFileSync(path.join(downloadsDir(), NODE_NAME)))).not.toBe(ITEMS.node.sha256);

    const result = await buildImages(options());
    expect(downloadCalls.map((c) => c.url)).toEqual([NODE_URL]);
    expect(path.basename(downloadCalls[0]!.dest).startsWith(NODE_NAME)).toBe(true);
    // 构建用的是重新下载的、哈希正确的文件。
    expect(readFileSync(path.join(downloadsDir(), NODE_NAME)).equals(NODE_GOOD)).toBe(true);
    expect(stageSpecs.length).toBeGreaterThan(0);
    mustGet(result, 'agent');
  });

  test('重新下载后仍对不上：以 ImageInputError 失败，信息里有 Node 包文件名；不留这个文件；没有启动构建 VM', async () => {
    preload(ISO_NAME, ISO_GOOD);
    preload(NODE_NAME, NODE_BAD);
    contents.set(NODE_URL, NODE_BAD);

    const err = await buildImages(options()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err, '构建应失败').toBeInstanceOf(ImageInputError);
    expect((err as Error).message).toContain(NODE_NAME);
    expect(downloadCalls.map((c) => c.url)).toEqual([NODE_URL]);
    expect(filesNamedLike(NODE_NAME), '缓存目录里不应留下对不上的 Node 包或它的半截临时文件').toEqual([]);
    expect(stageSpecs, '不应启动构建 VM').toEqual([]);
  });
});

describe('vm-image / 下载的安装介质和运行时先校验哈希 / 缓存里的文件正确', () => {
  test('缓存里已有哈希正确的 ISO 和 Node 包：一次下载也不发起', async () => {
    preload(ISO_NAME, ISO_GOOD);
    preload(NODE_NAME, NODE_GOOD);

    const result = await buildImages(options());
    expect(downloadCalls).toEqual([]);
    mustGet(result, 'agent');
    // 缓存里的文件没被动过。
    expect(readFileSync(path.join(downloadsDir(), ISO_NAME)).equals(ISO_GOOD)).toBe(true);
    expect(readFileSync(path.join(downloadsDir(), NODE_NAME)).equals(NODE_GOOD)).toBe(true);
  });
});

describe('vm-image / 镜像按构建输入的内容哈希命名和缓存 / 输入不变', () => {
  test('同样的输入再构建：返回同一个镜像路径，不启动构建 VM，也不下载', async () => {
    const first = await buildImages(options());
    const firstAgent = mustGet(first, 'agent');
    const firstRouter = mustGet(first, 'router');
    expect(stageSpecs.length, '第一次应真的构建').toBeGreaterThan(0);
    expect(path.dirname(firstAgent.path)).toBe(cacheDir);
    expect(path.basename(firstAgent.path)).toMatch(IMAGE_NAME_RE);
    expect(path.basename(firstAgent.path).startsWith('agent-')).toBe(true);
    expect(path.basename(firstRouter.path).startsWith('router-')).toBe(true);

    stageSpecs.length = 0;
    downloadCalls.length = 0;
    const second = await buildImages(options());
    const secondAgent = mustGet(second, 'agent');
    const secondRouter = mustGet(second, 'router');
    expect(secondAgent.path).toBe(firstAgent.path);
    expect(secondRouter.path).toBe(firstRouter.path);
    expect(secondAgent.cached).toBe(true);
    expect(secondRouter.cached).toBe(true);
    expect(stageSpecs, '第二次不应启动构建 VM').toEqual([]);
    expect(downloadCalls, '第二次不应下载').toEqual([]);
  });
});

describe('vm-image / 镜像按构建输入的内容哈希命名和缓存 / 中转端代码变了', () => {
  test('只换中转端包的内容：agent 镜像文件名不同；旧的 agent 镜像还在，内容和修改时间不变', async () => {
    const first = await buildImages(options());
    const oldAgent = mustGet(first, 'agent');
    const oldBytes = readFileSync(oldAgent.path);
    const oldMtime = statSync(oldAgent.path).mtimeMs;

    agentPackage = AGENT_V2;
    stageSpecs.length = 0;
    const second = await buildImages(options());
    const newAgent = mustGet(second, 'agent');

    expect(path.basename(newAgent.path)).toMatch(IMAGE_NAME_RE);
    expect(path.basename(newAgent.path).startsWith('agent-')).toBe(true);
    expect(newAgent.path).not.toBe(oldAgent.path);
    expect(newAgent.manifest.hash).not.toBe(oldAgent.manifest.hash);
    expect(newAgent.cached).toBe(false);
    expect(stageSpecs.some((s) => s.kind === 'agent'), '应重新构建 agent 镜像').toBe(true);
    expect(existsSync(newAgent.path)).toBe(true);

    expect(existsSync(oldAgent.path), '旧镜像应保留').toBe(true);
    expect(readFileSync(oldAgent.path).equals(oldBytes)).toBe(true);
    expect(statSync(oldAgent.path).mtimeMs).toBe(oldMtime);
    expect(existsSync(oldAgent.manifestPath), '旧镜像的清单应保留').toBe(true);
  });

  // 同一条需求「任何一项输入变化，产生新的文件名」的另两种输入（审查 C1-6）
  test('改 autoinstall 的一个文件：base、agent、router 三个产物都换了文件名', async () => {
    const first = await buildImages(options());
    const before = (['base', 'agent', 'router'] as const).map((k) => mustGet(first, k).path);

    writeFileSync(path.join(hypervDir, 'autoinstall', 'user-data'), '#cloud-config\n# deepsea-test autoinstall v2\n');
    stageSpecs.length = 0;
    const second = await buildImages(options());
    const after = (['base', 'agent', 'router'] as const).map((k) => mustGet(second, k).path);

    for (let i = 0; i < 3; i++) expect(after[i], `${['base', 'agent', 'router'][i]} 应换文件名`).not.toBe(before[i]);
  });

  test('改 provision/router 的一个文件：只有 router 换了文件名，agent 不变', async () => {
    const first = await buildImages(options());
    const agentBefore = mustGet(first, 'agent').path;
    const routerBefore = mustGet(first, 'router').path;

    writeFileSync(path.join(hypervDir, 'provision', 'router', 'provision.sh'), '#!/bin/bash\necho deepsea-test router v2\n');
    stageSpecs.length = 0;
    const second = await buildImages(options());

    expect(mustGet(second, 'router').path).not.toBe(routerBefore);
    expect(mustGet(second, 'router').cached).toBe(false);
    expect(mustGet(second, 'agent').path).toBe(agentBefore);
    expect(mustGet(second, 'agent').cached).toBe(true);
    expect(stageSpecs.map((s) => s.kind)).toEqual(['router']);
  });
});

describe('vm-image / 镜像按构建输入的内容哈希命名和缓存 / 镜像是只读的', () => {
  test('构建完成后镜像文件带只读属性；清单里有 claude 版本、Node 版本和 Ubuntu ISO 的文件名', async () => {
    const result = await buildImages(options());
    const images = (['base', 'agent', 'router'] as const).map((k) => result[k]).filter((x): x is BuiltImage => x !== undefined);
    expect(images.map((i) => i.kind).sort()).toEqual(expect.arrayContaining(['agent', 'router']));

    for (const img of images) {
      expect(existsSync(img.path), `${img.kind} 镜像应存在`).toBe(true);
      // Windows 上 Node 把只读属性映射成没有写权限位。
      expect(statSync(img.path).mode & 0o200, `${img.kind} 镜像应为只读`).toBe(0);
      // 清单在镜像旁边。
      expect(path.dirname(img.manifestPath)).toBe(path.dirname(img.path));
      expect(path.basename(img.manifestPath).endsWith('.manifest.json')).toBe(true);
      expect(path.basename(img.manifestPath).startsWith(path.basename(img.path, '.vhdx'))).toBe(true);
    }

    const agent = mustGet(result, 'agent');
    const manifest = JSON.parse(readFileSync(agent.manifestPath, 'utf8')) as ImageManifest;
    expect(manifest.claudeVersion).toBe(CLAUDE_VERSION);
    expect(manifest.nodeVersion).toBe(NODE_VERSION);
    expect(manifest.ubuntuIso).toBe(ISO_NAME);
    expect(manifest.kind).toBe('agent');
    expect(manifest.file).toBe(path.basename(agent.path));
    expect(path.basename(agent.path)).toBe(`agent-${manifest.hash}.vhdx`);
  });
});
