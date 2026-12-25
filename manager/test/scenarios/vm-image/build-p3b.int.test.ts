// 场景测试：vm-image / claude 走 stable 通道（装完没有这一项），以及 buildImages 的新选项 salt、onProgress。
// 依据：openspec/changes/p3b-vm-access/specs/vm-image/spec.md「claude 走 stable 通道」（装完没有这一项）；
//       design.md 决策 3（buildImages 加 onProgress、salt：salt 只参与 agent 镜像的输入哈希，默认 0 不改变现有的哈希值）、
//       决策 10（provision 脚本装完后断言 settings.json 里 autoUpdatesChannel 是 stable，没有就构建失败）；
//       tasks.md 5.1。
//
// 集成层，全部注入，不碰网络和 Hyper-V（写法照 build.test.ts）：
// - download：假下载函数，按 url 往 dest 写内容；
// - stageRunner：假的，记录每个 StageSpec；成功时先调 spec.onConvert?.()（模拟真执行器在 Convert-VHD 之前调它），
//   再往 outputDisk 写占位内容，返回 markers。agent 阶段的清单行由测试设定（模拟 provision 脚本报告的设置）；
// - hypervDir：临时目录里的假模板；agentPackage：固定的 TarEntry。
// "装完没有这一项"里 provision 脚本对 settings.json 的断言在 VM 里做，集成层看不到；这里用替身的清单行模拟
// "脚本报告的 autoUpdatesChannel 不是 stable"，断言 buildImages 自己也会拒绝（接口约定的第二道检查）。
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { buildImages, ImageBuildError } from '../../../src/hyperv/image/build.ts';
import type { BuildImagesOptions, BuiltImage, ImageKind, StageRunner, StageSpec } from '../../../src/hyperv/image/build.ts';
import type { Downloader } from '../../../src/hyperv/image/download.ts';
import type { DownloadItem } from '../../../src/hyperv/image/inputs.ts';
import type { TarEntry } from '../../../src/hyperv/image/tar.ts';

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

const ISO_URL = 'https://example.invalid/ubuntu-test.iso';
const NODE_URL = 'https://example.invalid/node-test.tar.xz';
const ISO_GOOD = Buffer.from('deepsea-test 假的 Ubuntu ISO 内容（p3b）\n');
const NODE_GOOD = Buffer.from('deepsea-test 假的 Node 二进制包内容（p3b）\n');
const ITEMS: { ubuntuIso: DownloadItem; node: DownloadItem } = {
  ubuntuIso: { name: 'ubuntu-test.iso', url: ISO_URL, sha256: sha256(ISO_GOOD) },
  node: { name: 'node-test.tar.xz', url: NODE_URL, sha256: sha256(NODE_GOOD) },
};

const CLAUDE_VERSION = '2.1.999 (Claude Code)';
const NODE_VERSION = 'v24.24.0';

/** 清单行（去掉 `DEEPSEA-BUILD ` 前缀）。channel 为 undefined 时不带 autoUpdatesChannel 这一项。 */
function manifestMarker(channel: string | undefined): string {
  const body: Record<string, string> = { claudeVersion: CLAUDE_VERSION, nodeVersion: NODE_VERSION };
  if (channel !== undefined) body.autoUpdatesChannel = channel;
  return `manifest ${JSON.stringify(body)}`;
}

const AGENT_PACKAGE: TarEntry[] = [
  { path: 'agent/package.json', data: Buffer.from('{"name":"@deepsea/agent"}') },
  { path: 'agent/src/main.ts', data: Buffer.from('p3b') },
];

type ProgressEvent = { kind: ImageKind; phase: 'download' | 'install' | 'provision' | 'convert' | 'done' };

/** 替身 agent 阶段的行为。 */
interface FakeBehavior {
  /** agent 清单行里 autoUpdatesChannel 的值；undefined 表示没有这一项。 */
  agentChannel: string | undefined;
  /** 为 true 时 agent 阶段报告 `failed x`（不发完成行、不调 onConvert、不写盘）。 */
  agentFails: boolean;
}

function fakeDownloader(contents: Map<string, Buffer>): Downloader {
  return async (url, dest) => {
    const data = contents.get(url);
    if (data === undefined) throw new Error(`假下载：没有设定 ${url} 的内容`);
    writeFileSync(dest, data);
  };
}

function fakeStageRunner(specs: StageSpec[], behavior: FakeBehavior): StageRunner {
  return async (spec) => {
    specs.push({ ...spec, dvds: [...spec.dvds] });
    if (spec.kind === 'agent' && behavior.agentFails) {
      return { markers: ['failed x', 'DEEPSEA-BUILD failed x'] };
    }
    // 真执行器在把工作盘合成独立的盘（Convert-VHD）之前调 onConvert。
    spec.onConvert?.();
    writeFileSync(spec.outputDisk, Buffer.from(`deepsea-test 占位盘 ${spec.kind}\n`));
    const markers: string[] = [];
    if (spec.kind === 'agent') markers.push(manifestMarker(behavior.agentChannel));
    markers.push(spec.doneMarker);
    const prefix = 'DEEPSEA-BUILD ';
    if (spec.doneMarker.startsWith(prefix)) markers.push(spec.doneMarker.slice(prefix.length));
    return { markers };
  };
}

function makeHypervDir(): string {
  const dir = makeTempDir('vmimage-p3b-hyperv');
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
let stageSpecs: StageSpec[] = [];
let behavior: FakeBehavior = { agentChannel: 'stable', agentFails: false };
let events: ProgressEvent[] = [];

beforeEach(() => {
  cacheDir = makeTempDir('vmimage-p3b-cache');
  hypervDir = makeHypervDir();
  stageSpecs = [];
  behavior = { agentChannel: 'stable', agentFails: false };
  events = [];
});

afterEach(() => {
  makeWritable(cacheDir);
});

function options(extra: Partial<BuildImagesOptions> = {}): BuildImagesOptions {
  return {
    cacheDir,
    items: ITEMS,
    download: fakeDownloader(
      new Map([
        [ISO_URL, ISO_GOOD],
        [NODE_URL, NODE_GOOD],
      ]),
    ),
    stageRunner: fakeStageRunner(stageSpecs, behavior),
    hypervDir,
    agentPackage: async () => AGENT_PACKAGE,
    buildVmName: (kind, hash) => `deepsea-test-build-${kind}-${hash}`,
    ...extra,
  };
}

function mustGet(result: Record<ImageKind, BuiltImage | undefined>, kind: ImageKind): BuiltImage {
  const img = result[kind];
  expect(img, `应返回 ${kind} 产物`).toBeDefined();
  return img!;
}

/** 把调用（同步抛错或返回被拒的 Promise）统一成"拿到的错误"，没出错时是 undefined。 */
async function errorOf(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e;
  }
}

/** cacheDir 顶层的 agent 产物和清单（agent-<哈希>.vhdx / .manifest.json）。 */
function agentArtifacts(): string[] {
  return readdirSync(cacheDir).filter((n) => /^agent-.*\.(vhdx|manifest\.json)$/.test(n));
}

describe('vm-image / claude 走 stable 通道 / 装完没有这一项', () => {
  for (const [label, channel] of [
    ['清单行没有 autoUpdatesChannel', undefined],
    ['清单行的 autoUpdatesChannel 是 latest', 'latest'],
  ] as const) {
    test(`${label}：以 ImageBuildError 失败，缓存目录里没有 agent 镜像和它的清单`, async () => {
      behavior.agentChannel = channel;
      const err = await errorOf(() => buildImages(options()));
      // 前提：agent 阶段确实跑了（失败是它的报告引起的，不是更早的步骤）。
      expect(stageSpecs.some((s) => s.kind === 'agent'), '应跑过 agent 阶段').toBe(true);
      expect(err, '构建应失败').toBeInstanceOf(ImageBuildError);
      expect(agentArtifacts(), '不应产出 agent 镜像或清单').toEqual([]);
    });
  }
});

describe('vm-image / claude 走 stable 通道：清单里记下 claudeChannel', () => {
  test('agent 阶段报告 stable 时构建成功，manifest.json 里 claudeChannel 是 stable', async () => {
    const result = await buildImages(options());
    const agent = mustGet(result, 'agent');
    const manifest = JSON.parse(readFileSync(agent.manifestPath, 'utf8')) as Record<string, unknown>;
    expect(manifest.claudeChannel).toBe('stable');
    expect(manifest.claudeVersion).toBe(CLAUDE_VERSION);
  });
});

describe('vm-image / buildImages 的 salt：只参与 agent 镜像的输入哈希', () => {
  test('不给 salt 和给 0：agent 文件名相同，第二次缓存命中、不调 stageRunner', async () => {
    const first = await buildImages(options());
    const agentPath = mustGet(first, 'agent').path;
    expect(stageSpecs.length, '第一次应真的构建').toBeGreaterThan(0);

    stageSpecs.length = 0;
    const second = await buildImages(options({ salt: 0 }));
    expect(mustGet(second, 'agent').path).toBe(agentPath);
    expect(mustGet(second, 'agent').cached).toBe(true);
    expect(stageSpecs, '给 0 时应命中缓存').toEqual([]);
  });

  test('给 1：agent 文件名不同、router 文件名相同，只为 agent 跑了一次阶段（base 命中缓存）', async () => {
    const first = await buildImages(options());
    const agentBefore = mustGet(first, 'agent');
    const routerBefore = mustGet(first, 'router');

    stageSpecs.length = 0;
    const second = await buildImages(options({ salt: 1 }));
    const agentAfter = mustGet(second, 'agent');
    const routerAfter = mustGet(second, 'router');
    expect(path.basename(agentAfter.path)).toMatch(/^agent-[0-9a-f]{16}\.vhdx$/);
    expect(agentAfter.path).not.toBe(agentBefore.path);
    expect(agentAfter.cached).toBe(false);
    expect(routerAfter.path).toBe(routerBefore.path);
    expect(routerAfter.cached).toBe(true);
    expect(stageSpecs.map((s) => s.kind)).toEqual(['agent']);
  });

  for (const bad of [-1, 1.5, Number.NaN]) {
    test(`salt 为 ${String(bad)}：抛错，没有启动构建 VM`, async () => {
      const err = await errorOf(() => buildImages(options({ salt: bad })));
      expect(err, '应抛错').toBeDefined();
      expect(err instanceof ImageBuildError || err instanceof TypeError, `错误类型：${String(err)}`).toBe(true);
      expect(stageSpecs, '不应启动构建 VM').toEqual([]);
    });
  }
});

describe('vm-image / buildImages 的 onProgress：按阶段依次报告进度', () => {
  test('缓存里什么都没有：base、agent、router 的完整事件序列', async () => {
    await buildImages(options({ onProgress: (e: ProgressEvent) => events.push({ kind: e.kind, phase: e.phase }) }));
    expect(events).toEqual([
      { kind: 'base', phase: 'download' },
      { kind: 'agent', phase: 'download' },
      { kind: 'base', phase: 'install' },
      { kind: 'base', phase: 'convert' },
      { kind: 'base', phase: 'done' },
      { kind: 'agent', phase: 'provision' },
      { kind: 'agent', phase: 'convert' },
      { kind: 'agent', phase: 'done' },
      { kind: 'router', phase: 'provision' },
      { kind: 'router', phase: 'convert' },
      { kind: 'router', phase: 'done' },
    ]);
  });

  test('base 已缓存、只缺 agent：只有 agent 的四个事件', async () => {
    await buildImages(options());
    stageSpecs.length = 0;
    await buildImages(options({ salt: 1, onProgress: (e: ProgressEvent) => events.push({ kind: e.kind, phase: e.phase }) }));
    // 前提：确实只构建了 agent。
    expect(stageSpecs.map((s) => s.kind)).toEqual(['agent']);
    expect(events).toEqual([
      { kind: 'agent', phase: 'download' },
      { kind: 'agent', phase: 'provision' },
      { kind: 'agent', phase: 'convert' },
      { kind: 'agent', phase: 'done' },
    ]);
  });

  test('全部缓存命中：一个事件都没有', async () => {
    await buildImages(options());
    stageSpecs.length = 0;
    await buildImages(options({ onProgress: (e: ProgressEvent) => events.push({ kind: e.kind, phase: e.phase }) }));
    expect(stageSpecs, '前提：第二次全部命中缓存').toEqual([]);
    expect(events).toEqual([]);
  });

  test('agent 阶段失败：序列停在 agent 的 provision，之后不再有事件', async () => {
    behavior.agentFails = true;
    const err = await errorOf(() =>
      buildImages(options({ onProgress: (e: ProgressEvent) => events.push({ kind: e.kind, phase: e.phase }) })),
    );
    expect(err, '构建应失败').toBeInstanceOf(ImageBuildError);
    expect(events).toEqual([
      { kind: 'base', phase: 'download' },
      { kind: 'agent', phase: 'download' },
      { kind: 'base', phase: 'install' },
      { kind: 'base', phase: 'convert' },
      { kind: 'base', phase: 'done' },
      { kind: 'agent', phase: 'provision' },
    ]);
  });
});
