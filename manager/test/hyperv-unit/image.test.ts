// 单元测试：镜像构建（manager/src/hyperv/image/，design.md 决策 7）。
// 输入哈希、可复现的 tar、中转端包的文件清单、下载的临时文件、产物先写临时文件再改名、
// 构建失败时删构建 VM 并在错误里给出串口日志的位置。全部注入，不碰网络和 Hyper-V。
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTempDir } from '../../../packages/test-kit/src/index.ts';
import { HyperVOpError } from '../../src/hyperv/errors.ts';
import { agentPackageEntries, agentPackageFiles } from '../../src/hyperv/image/agent-package.ts';
import { BUILD_DISK_GIB, buildImages, buildParamsText, IMAGE_BUILDER_VERSION, ImageBuildError, parseManifestMarker, STAGE1_DONE, STAGE2_DONE } from '../../src/hyperv/image/build.ts';
import type { BuildImagesOptions, StageRunner, StageSpec } from '../../src/hyperv/image/build.ts';
import { createHttpDownload, ensureDownloaded, ImageInputError } from '../../src/hyperv/image/download.ts';
import { inputHash } from '../../src/hyperv/image/hash.ts';
import { hypervStageRunner, serialPipeName } from '../../src/hyperv/image/hyperv-stage.ts';
import { buildTar } from '../../src/hyperv/image/tar.ts';
import type { OpName } from '../../src/hyperv/validate.ts';
import { validateOpParams } from '../../src/hyperv/validate.ts';
import type { OpRunner } from '../../src/hyperv/vms.ts';

const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

function listAll(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listAll(full));
    else out.push(full);
  }
  return out;
}

const dirsToFix: string[] = [];
afterEach(() => {
  for (const d of dirsToFix.splice(0)) for (const f of listAll(d)) chmodSync(f, 0o644);
});

describe('inputHash', () => {
  const a = { name: 'a', sha256: sha('a') };
  const b = { name: 'b', sha256: sha('b') };
  test('和顺序无关，16 位十六进制，按约定拼接', () => {
    expect(inputHash([a, b])).toBe(inputHash([b, a]));
    expect(inputHash([a, b])).toMatch(/^[0-9a-f]{16}$/);
    expect(inputHash([a, b])).toBe(sha(`a\0${a.sha256}\nb\0${b.sha256}\n`).slice(0, 16));
  });
  test('任何一项变了哈希就变', () => {
    expect(inputHash([a, b])).not.toBe(inputHash([a, { name: 'b', sha256: sha('c') }]));
    expect(inputHash([a, b])).not.toBe(inputHash([a, { name: 'c', sha256: b.sha256 }]));
  });
  test('名字重复、为空，sha256 不合格时抛错', () => {
    expect(() => inputHash([a, a])).toThrow(/duplicate/);
    expect(() => inputHash([{ name: '', sha256: a.sha256 }])).toThrow(/bad input name/);
    expect(() => inputHash([{ name: 'x', sha256: a.sha256.toUpperCase() }])).toThrow(/bad sha256/);
    expect(() => inputHash([{ name: 'x', sha256: 'abc' }])).toThrow(/bad sha256/);
  });
});

/** 解析 tar：返回每个条目的头字段和数据，并校验校验和。 */
function parseTar(buf: Buffer): { path: string; mode: number; size: number; mtime: number; uid: number; data: Buffer }[] {
  const out = [];
  let off = 0;
  const str = (b: Buffer) => b.toString('utf8').replace(/\0.*$/s, '');
  for (;;) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    expect(parseInt(str(h.subarray(148, 156)).trim(), 8)).toBe(sum);
    expect(str(h.subarray(257, 263))).toBe('ustar');
    expect(String.fromCharCode(h[156]!)).toBe('0');
    const name = str(h.subarray(0, 100));
    const prefix = str(h.subarray(345, 500));
    const size = parseInt(str(h.subarray(124, 136)), 8);
    out.push({
      path: prefix === '' ? name : `${prefix}/${name}`,
      mode: parseInt(str(h.subarray(100, 108)), 8),
      size,
      mtime: parseInt(str(h.subarray(136, 148)), 8),
      uid: parseInt(str(h.subarray(108, 116)), 8),
      data: Buffer.from(buf.subarray(off + 512, off + 512 + size)),
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  expect(buf.length - off).toBe(1024);
  return out;
}

describe('buildTar', () => {
  const longDir = `${'d'.repeat(120)}/${'e'.repeat(20)}`;
  const entries = [
    { path: 'b/two.txt', data: Buffer.from('two') },
    { path: 'a.sh', data: Buffer.from('#!/bin/sh\n'), mode: 0o755 },
    { path: `${longDir}/file.ts`, data: Buffer.alloc(1000, 7) },
  ];
  test('按路径排序，时间戳 0、属主 0，权限和内容原样', () => {
    const items = parseTar(buildTar(entries));
    expect(items.map((i) => i.path)).toEqual(['a.sh', 'b/two.txt', `${longDir}/file.ts`]);
    for (const i of items) {
      expect(i.mtime).toBe(0);
      expect(i.uid).toBe(0);
    }
    expect(items[0]!.mode).toBe(0o755);
    expect(items[1]!.mode).toBe(0o644);
    expect(items[2]!.data.equals(Buffer.alloc(1000, 7))).toBe(true);
  });
  test('同样的内容、不同的给出顺序得到同样的字节', () => {
    expect(buildTar(entries).equals(buildTar([...entries].reverse()))).toBe(true);
  });
  test('拒绝绝对路径、.. 段、反斜杠、重复和放不下的路径', () => {
    const d = Buffer.from('x');
    for (const p of ['/etc/passwd', 'a/../b', '..', 'a\\b', 'C:/x', 'a//b', './a', '']) {
      expect(() => buildTar([{ path: p, data: d }]), p).toThrow(/bad tar path/);
    }
    expect(() => buildTar([{ path: 'a', data: d }, { path: 'a', data: d }])).toThrow(/duplicate/);
    expect(() => buildTar([{ path: 'x'.repeat(101), data: d }])).toThrow(/too long/);
    expect(() => buildTar([{ path: `${'p'.repeat(156)}/x`, data: d }])).toThrow(/too long/);
  });
});

describe('中转端包的文件清单', () => {
  const files = [
    'agent/src/main.ts',
    'agent/src/main.test.ts',
    'agent/src/z/deep.ts',
    'agent/test/x.ts',
    'agent/package.json',
    'agent/tsconfig.json',
    'packages/protocol/src/index.ts',
    'packages/protocol/src/frames.test.ts',
    'packages/protocol/package.json',
    'packages/test-kit/src/index.ts',
    'manager/src/main.ts',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig.json',
    'docs/agent/src/x.ts',
  ];
  test('只取规定的文件，排除 *.test.ts，按路径排序', () => {
    expect(agentPackageFiles(files)).toEqual([
      'agent/package.json',
      'agent/src/main.ts',
      'agent/src/z/deep.ts',
      'package.json',
      'packages/protocol/package.json',
      'packages/protocol/src/index.ts',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
    ]);
  });
  test('同样的内容得到同样的 tar：和列出的顺序无关；内容变了哈希就变', async () => {
    const root = makeTempDir('image-agentpkg');
    const put = (rel: string, content: string) => {
      const full = path.join(root, ...rel.split('/'));
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    for (const f of files) put(f, `content of ${f}`);
    const t1 = buildTar(await agentPackageEntries(root, () => files));
    const t2 = buildTar(await agentPackageEntries(root, () => [...files].reverse()));
    expect(sha(t1)).toBe(sha(t2));
    expect(parseTar(t1).map((e) => e.path)).toEqual(agentPackageFiles(files));
    put('agent/src/main.test.ts', 'changed test');
    expect(sha(buildTar(await agentPackageEntries(root, () => files)))).toBe(sha(t1));
    put('agent/src/main.ts', 'changed');
    expect(sha(buildTar(await agentPackageEntries(root, () => files)))).not.toBe(sha(t1));
  });
  test('仓库里的真实清单含中转端入口，不含测试文件', async () => {
    const entries = await agentPackageEntries();
    const paths = entries.map((e) => e.path);
    expect(paths).toContain('agent/src/main.ts');
    expect(paths).toContain('pnpm-lock.yaml');
    expect(paths.some((p) => p.endsWith('.test.ts'))).toBe(false);
    expect(paths.some((p) => p.startsWith('manager/'))).toBe(false);
  });
});

describe('ensureDownloaded', () => {
  const good = Buffer.from('good');
  const item = { name: 'x.bin', url: 'https://example.invalid/x.bin', sha256: sha(good) };
  // makeTempDir 的目录里有 test-kit 自己的 pid 文件，下载目录用它下面的子目录（ensureDownloaded 会建）。
  const dlDir = () => path.join(makeTempDir('image-dl'), 'downloads');
  test('下载写到 .part，校验通过才改名', async () => {
    const dir = dlDir();
    const dests: string[] = [];
    const p = await ensureDownloaded(item, dir, async (_url, dest) => {
      dests.push(dest);
      writeFileSync(dest, good);
      expect(existsSync(path.join(dir, item.name))).toBe(false);
    });
    expect(dests).toEqual([path.join(dir, 'x.bin.part')]);
    expect(p).toBe(path.join(dir, 'x.bin'));
    expect(readdirSync(dir)).toEqual(['x.bin']);
  });
  test('下载函数出错：ImageInputError，信息里有文件名，不留 .part', async () => {
    const dir = dlDir();
    const err = await ensureDownloaded(item, dir, async (_url, dest) => {
      writeFileSync(dest, 'half');
      throw new Error('connection reset');
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageInputError);
    expect((err as Error).message).toContain('x.bin');
    expect(readdirSync(dir)).toEqual([]);
  });
  test('名字带路径时拒绝', async () => {
    const dir = dlDir();
    for (const name of ['../x', 'a/b', '..', '']) {
      await expect(ensureDownloaded({ ...item, name }, dir, async () => {})).rejects.toBeInstanceOf(ImageInputError);
    }
  });
});

describe('createHttpDownload 的空闲超时', () => {
  const IDLE_MS = 300;
  let server: http.Server | undefined;
  const sockets = new Set<Socket>();
  afterEach(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    if (server !== undefined) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  });
  /** 起一个只监听 127.0.0.1:0 的 HTTP 服务，返回 URL。 */
  async function serve(handler: http.RequestListener): Promise<string> {
    server = http.createServer(handler);
    server.on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/x.bin`;
  }
  const dest = () => path.join(makeTempDir('image-http'), 'x.bin.part');

  test('发了响应头和一段数据后不动了：空闲期限到就以"stalled"失败', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write('first');
    });
    const t0 = Date.now();
    const err = await createHttpDownload({ idleMs: IDLE_MS })(url, dest()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/stalled: no data for 300 ms/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(IDLE_MS - 10);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  test('一直不发响应头：同样以"stalled"失败', async () => {
    const url = await serve(() => {});
    const err = await createHttpDownload({ idleMs: IDLE_MS })(url, dest()).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/stalled/);
  });

  test('数据一直在来、总时长超过空闲期限：照常下完（期限按空闲算，不按总时长算）', async () => {
    const chunks = 8;
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': String(chunks) });
      let i = 0;
      const tick = setInterval(() => {
        res.write('a');
        if (++i === chunks) {
          clearInterval(tick);
          res.end();
        }
      }, 100);
    });
    const file = dest();
    const t0 = Date.now();
    await createHttpDownload({ idleMs: IDLE_MS })(url, file);
    expect(Date.now() - t0).toBeGreaterThan(IDLE_MS);
    expect(readFileSync(file, 'utf8')).toBe('a'.repeat(chunks));
  });

  test('HTTP 404：以带状态码的错误失败', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(404);
      res.end('no');
    });
    await expect(createHttpDownload({ idleMs: IDLE_MS })(url, dest())).rejects.toThrow(/HTTP 404/);
  });
});

describe('parseManifestMarker', () => {
  test('取第一条清单行；缺字段或不是 JSON 时为 undefined', () => {
    expect(parseManifestMarker(['x', 'manifest {"claudeVersion":"2.1.1","nodeVersion":"v24.24.0"}'])).toEqual({
      claudeVersion: '2.1.1',
      nodeVersion: 'v24.24.0',
    });
    expect(parseManifestMarker(['manifest {"claudeVersion":"2.1.1"}'])).toBeUndefined();
    expect(parseManifestMarker(['manifest {nope'])).toBeUndefined();
    expect(parseManifestMarker(['manifest {"claudeVersion":"","nodeVersion":"v"}'])).toBeUndefined();
    expect(parseManifestMarker([])).toBeUndefined();
  });
});

// ---- 编排 ----

const ISO = Buffer.from('iso');
const NODE = Buffer.from('node');
// p3b-vm-access：agent 镜像的清单行带 autoUpdatesChannel（vm-image「claude 走 stable 通道」），没有时构建失败
const MANIFEST_LINE = 'manifest {"claudeVersion":"2.1.9","nodeVersion":"v24.24.0","autoUpdatesChannel":"stable"}';

function setup(): { cacheDir: string; options: (runner: StageRunner) => BuildImagesOptions } {
  const cacheDir = makeTempDir('image-cache');
  dirsToFix.push(cacheDir);
  const hypervDir = makeTempDir('image-hyperv');
  for (const rel of ['autoinstall/user-data', 'provision/agent/user-data', 'provision/router/user-data', 'guest/agent/a.service', 'guest/router/r.sh']) {
    const full = path.join(hypervDir, ...rel.split('/'));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, `#!/bin/sh\n# ${rel}\n`);
  }
  mkdirSync(path.join(cacheDir, 'downloads'));
  writeFileSync(path.join(cacheDir, 'downloads', 'u.iso'), ISO);
  writeFileSync(path.join(cacheDir, 'downloads', 'n.tar.xz'), NODE);
  return {
    cacheDir,
    options: (stageRunner) => ({
      cacheDir,
      hypervDir,
      stageRunner,
      items: {
        ubuntuIso: { name: 'u.iso', url: 'https://example.invalid/u.iso', sha256: sha(ISO) },
        node: { name: 'n.tar.xz', url: 'https://example.invalid/n.tar.xz', sha256: sha(NODE) },
      },
      download: async () => {
        throw new Error('no download expected');
      },
      agentPackage: async () => [{ path: 'agent/src/main.ts', data: Buffer.from('x') }],
    }),
  };
}

const okStage =
  (extra: (spec: StageSpec) => void = () => {}): StageRunner =>
  async (spec) => {
    extra(spec);
    writeFileSync(spec.outputDisk, `disk ${spec.kind}`);
    return { markers: spec.kind === 'agent' ? [MANIFEST_LINE, 'done'] : [spec.doneMarker.slice('DEEPSEA-BUILD '.length)] };
  };

describe('buildImages', () => {
  test('阶段跑的时候产物和清单都还不在缓存目录里，工作盘在阶段的工作目录下；做完后工作目录删掉', async () => {
    const { cacheDir, options } = setup();
    const seen: StageSpec[] = [];
    const result = await buildImages(
      options(
        okStage((spec) => {
          seen.push(spec);
          const top = readdirSync(cacheDir).filter((f) => f.startsWith(`${spec.kind}-`));
          expect(top, `${spec.kind} 阶段进行中，缓存目录里不应有它的产物`).toEqual([]);
          expect(path.dirname(spec.outputDisk)).toBe(spec.workDir);
          expect(spec.workDir.startsWith(path.join(cacheDir, 'work'))).toBe(true);
          expect(existsSync(spec.workDir)).toBe(true);
        }),
      ),
    );
    expect(seen.map((s) => s.kind)).toEqual(['base', 'agent', 'router']);
    for (const s of seen) expect(existsSync(s.workDir)).toBe(false);
    expect(readFileSync(result.agent!.path, 'utf8')).toBe('disk agent');
    expect(result.agent!.manifest.inputs.some((i) => i.name === 'agent-package')).toBe(true);
    // 构建参数（盘大小、构建器版本号）是三个产物共同的输入
    const params = { name: 'generated:build-params', sha256: sha(Buffer.from(buildParamsText())) };
    for (const kind of ['base', 'agent', 'router'] as const) expect(result[kind]!.manifest.inputs, kind).toContainEqual(params);
    expect(JSON.parse(buildParamsText())).toEqual({ builderVersion: IMAGE_BUILDER_VERSION, diskGiB: BUILD_DISK_GIB });
  });

  test('第一阶段挂 ISO 和 autoinstall seed 并回答 autoinstall；第二阶段以 base 为父盘', async () => {
    const { cacheDir, options } = setup();
    const seen: StageSpec[] = [];
    const result = await buildImages(options(okStage((s) => seen.push({ ...s, dvds: [...s.dvds] }))));
    const [base, agent] = seen;
    expect(base!.dvds[0]).toBe(path.join(cacheDir, 'downloads', 'u.iso'));
    expect(base!.dvds).toHaveLength(2);
    expect(base!.answerAutoinstall).toBe(true);
    expect(base!.parentDisk).toBe('');
    expect(base!.doneMarker).toBe(STAGE1_DONE);
    expect(agent!.answerAutoinstall).toBe(false);
    expect(agent!.parentDisk).toBe(result.base!.path);
    expect(agent!.dvds).toHaveLength(1);
    expect(agent!.doneMarker).toBe(STAGE2_DONE);
  });

  test('阶段失败：ImageBuildError，信息里有串口日志的位置；不留产物、清单和工作目录', async () => {
    const { cacheDir, options } = setup();
    let spec: StageSpec | undefined;
    const err = await buildImages(
      options(async (s) => {
        spec = s;
        writeFileSync(s.serialLog, 'boot log\n');
        throw new Error('vm crashed');
      }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageBuildError);
    expect((err as Error).message).toContain(spec!.serialLog);
    expect((err as Error).message).toContain('vm crashed');
    expect(readFileSync(spec!.serialLog, 'utf8')).toBe('boot log\n');
    expect(existsSync(spec!.workDir)).toBe(false);
    expect(readdirSync(cacheDir).filter((f) => f.startsWith('base-'))).toEqual([]);
  });

  test('串口上有 failed、没有做完的标记、没有清单行、没有出盘：都算失败', async () => {
    const cases: [string, StageRunner][] = [
      ['failed', async (s) => (writeFileSync(s.outputDisk, 'd'), { markers: ['failed apt', s.doneMarker.slice('DEEPSEA-BUILD '.length)] })],
      ['no done', async (s) => (writeFileSync(s.outputDisk, 'd'), { markers: [] })],
      ['no disk', async (s) => ({ markers: [s.doneMarker.slice('DEEPSEA-BUILD '.length)] })],
      [
        'no manifest',
        async (s) => (writeFileSync(s.outputDisk, 'd'), { markers: s.kind === 'agent' ? ['done'] : [s.doneMarker.slice('DEEPSEA-BUILD '.length)] }),
      ],
    ];
    for (const [label, runner] of cases) {
      const { cacheDir, options } = setup();
      const err = await buildImages({ ...options(runner), kinds: ['agent'] }).catch((e: unknown) => e);
      expect(err, label).toBeInstanceOf(ImageBuildError);
      expect((err as Error).message, label).toContain('serial log:');
      expect(readdirSync(cacheDir).filter((f) => f.startsWith('agent-')), label).toEqual([]);
    }
  });

  test('只有产物没有清单不算命中，会重建', async () => {
    const { cacheDir, options } = setup();
    const first = await buildImages({ ...options(okStage()), kinds: ['router'] });
    chmodSync(first.router!.manifestPath, 0o644);
    writeFileSync(first.router!.manifestPath, 'not json');
    const kinds: string[] = [];
    const second = await buildImages({ ...options(okStage((s) => kinds.push(s.kind))), kinds: ['router'] });
    expect(kinds).toEqual(['router']);
    expect(second.router!.cached).toBe(false);
    expect(second.router!.path).toBe(first.router!.path);
    expect(lstatSync(second.router!.path).mode & 0o200).toBe(0);
    void cacheDir;
  });
});

// ---- Hyper-V 阶段 ----

interface Call {
  op: OpName;
  params: Record<string, unknown>;
}

/** states：getVmState 依次返回的状态，用完后一直返回最后一个；默认一直是 Off。 */
function fakeOps(fail: Partial<Record<OpName, Error>> = {}, states: readonly string[] = ['Off']): { calls: Call[]; runner: OpRunner } {
  const calls: Call[] = [];
  let stateCalls = 0;
  const runner: OpRunner = async (op, params) => {
    validateOpParams(op, params);
    calls.push({ op, params });
    if (fail[op] !== undefined) throw fail[op];
    if (op === 'getVmState') return { state: states[Math.min(stateCalls++, states.length - 1)] };
    if (op === 'convertVhd') writeFileSync(params.dest as string, 'converted');
    return null;
  };
  return { calls, runner };
}

function stageSpec(dir: string, extra: Partial<StageSpec> = {}): StageSpec {
  mkdirSync(path.join(dir, 'work'), { recursive: true });
  return {
    kind: 'agent',
    vmName: 'deepsea-test-1-build-agent',
    workDir: path.join(dir, 'work'),
    parentDisk: path.join(dir, 'base.vhdx'),
    diskGiB: 16,
    dvds: [path.join(dir, 'seed.iso')],
    answerAutoinstall: false,
    doneMarker: STAGE2_DONE,
    timeoutMs: 5_000,
    serialLog: path.join(dir, 'serial.log'),
    outputDisk: path.join(dir, 'work', 'out.vhdx'),
    ...extra,
  };
}

describe('hypervStageRunner', () => {
  test('建 VM、开机、读串口、等关机、导出盘，最后删 VM；串口原文写进日志', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps();
    const serial = new PassThrough();
    const pipes: string[] = [];
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async (p) => {
        pipes.push(p);
        setTimeout(() => serial.write('noise\r\n[  1.0] DEEPSEA-BUILD manifest {"a":1}\r\nDEEPSEA-BUILD done\r\n'), 10);
        return serial;
      },
    });
    const spec = stageSpec(dir);
    const r = await run(spec);
    expect(r.markers).toEqual(['manifest {"a":1}', 'done']);
    expect(pipes).toEqual([`\\\\.\\pipe\\${serialPipeName(spec.vmName)}`]);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'getVmState', 'convertVhd', 'removeVm']);
    expect(calls[0]!.params).toMatchObject({ name: spec.vmName, parentDisk: spec.parentDisk, dvdPaths: spec.dvds, pipeName: serialPipeName(spec.vmName), switchName: 'Default Switch' });
    expect(calls[3]!.params).toEqual({ source: path.win32.join(spec.workDir, 'disk.vhdx'), dest: spec.outputDisk });
    expect(readFileSync(spec.serialLog, 'utf8')).toContain('noise\r\n');
  });

  test('串口断开、VM 还在运行（重启）：重新连串口，之后看到标记照常完成', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({}, ['Running', 'Off']);
    const first = new PassThrough();
    const second = new PassThrough();
    let opened = 0;
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        opened++;
        if (opened === 1) {
          setTimeout(() => first.end('rebooting\n'), 10);
          return first;
        }
        setTimeout(() => second.write('DEEPSEA-BUILD done\n'), 10);
        return second;
      },
    });
    const r = await run(stageSpec(dir));
    expect(opened).toBe(2);
    expect(r.markers).toEqual(['done']);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'getVmState', 'getVmState', 'convertVhd', 'removeVm']);
  });

  test('串口断开、VM 已经关机、没见到标记：立即失败并删 VM，不等到期限、不导出盘', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({}, ['Off']);
    const serial = new PassThrough();
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        setTimeout(() => serial.end('DEEPSEA-BUILD something-else\n'), 10);
        return serial;
      },
    });
    const t0 = Date.now();
    // 期限 60 秒，失败应远早于它
    const err = await run(stageSpec(dir, { timeoutMs: 60_000 })).catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect((err as Error).message).toContain(`vm powered off before "${STAGE2_DONE}"`);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'getVmState', 'removeVm']);
  });

  // review.md 第 49 条：实测串口丢过 manifest 行尾的 \n，done 跟在 \r 后面
  test('前一行的换行丢了（只剩 \\r）：下一条标记照样认出来', async () => {
    const dir = makeTempDir('image-stage');
    const { runner } = fakeOps();
    const serial = new PassThrough();
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        // 分两块送，\r 和后面的标记不在同一块
        setTimeout(() => {
          serial.write('DEEPSEA-BUILD manifest {"a":1}\r');
          setTimeout(() => serial.write('DEEPSEA-BUILD done\r\n'), 10);
        }, 10);
        return serial;
      },
    });
    const r = await run(stageSpec(dir));
    expect(r.markers).toEqual(['manifest {"a":1}', 'done']);
  });

  // 审查 R2-I-1：断开时 Hyper-V 还报 Running、随后才变 Off，管道也不在了
  test('串口断开时还是 Running、重连连不上、随后变 Off：按重连期限再查状态，远早于阶段期限失败', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({}, ['Running', 'Off']);
    const serial = new PassThrough();
    const deadlines: number[] = [];
    let opened = 0;
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      reconnectMs: 50,
      openSerial: async (_p, deadline) => {
        opened++;
        if (opened === 1) {
          setTimeout(() => serial.end('DEEPSEA-BUILD something-else\n'), 10);
          return serial;
        }
        // 管道不在了：一直连到给的期限才放弃
        deadlines.push(deadline - Date.now());
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
        throw new Error('cannot connect to serial pipe: ENOENT');
      },
    });
    const t0 = Date.now();
    const err = await run(stageSpec(dir, { timeoutMs: 60_000 })).catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect((err as Error).message).toContain(`vm powered off before "${STAGE2_DONE}"`);
    // 重连的期限是 reconnectMs，不是阶段期限
    expect(deadlines).toHaveLength(1);
    expect(deadlines[0]!).toBeLessThanOrEqual(50);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'getVmState', 'getVmState', 'removeVm']);
  });

  test('串口断开后一直 Running、管道一直连不上：到阶段期限以连不上的错误失败', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({}, ['Running']);
    const serial = new PassThrough();
    let opened = 0;
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      reconnectMs: 50,
      openSerial: async (_p, deadline) => {
        opened++;
        if (opened === 1) {
          setTimeout(() => serial.end('rebooting\n'), 10);
          return serial;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
        throw new Error('cannot connect to serial pipe: ENOENT');
      },
    });
    const t0 = Date.now();
    // 要跑满阶段期限才能看到"到期限失败"，所以这条用例约 0.4 秒，超出单元测试 0.1 秒的预算
    const err = await run(stageSpec(dir, { timeoutMs: 400 })).catch((e: unknown) => e);
    expect((err as Error).message).toContain('cannot connect to serial pipe');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(390);
    // 期间每次连不上都再查了一次状态
    expect(calls.filter((c) => c.op === 'getVmState').length).toBeGreaterThan(2);
    expect(calls.at(-1)!.op).toBe('removeVm');
  });

  test('串口断开后状态是 OffCritical：同样当成已经关机，立即失败', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({}, ['OffCritical']);
    const serial = new PassThrough();
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        setTimeout(() => serial.end('x\n'), 10);
        return serial;
      },
    });
    const err = await run(stageSpec(dir, { timeoutMs: 60_000 })).catch((e: unknown) => e);
    expect((err as Error).message).toContain(`vm powered off before "${STAGE2_DONE}"`);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'getVmState', 'removeVm']);
  });

  test('第一阶段：输入 yes 的期间标记和串口断开一起到、VM 随后关机：照常完成，不当成提前关机', async () => {
    const dir = makeTempDir('image-stage');
    const base = fakeOps();
    const serial = new PassThrough();
    // typeText 返回之前串口已经送完标记并结束：循环回来时流已关闭，标记已经在了
    const runner: OpRunner = async (op, params) => {
      const r = await base.runner(op, params);
      if (op === 'typeText') {
        serial.end('DEEPSEA-BUILD stage1-late\n');
        await new Promise((resolve) => setImmediate(resolve));
      }
      return r;
    };
    const run = hypervStageRunner({ runner, pollMs: 5, answerDelayMs: 0, answerIntervalMs: 1000, openSerial: async () => serial });
    const r = await run(stageSpec(dir, { kind: 'base', answerAutoinstall: true, doneMarker: STAGE1_DONE, parentDisk: '' }));
    expect(r.markers).toEqual(['stage1-late']);
    expect(base.calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'typeText', 'getVmState', 'convertVhd', 'removeVm']);
  });

  test('开机失败：删掉构建 VM，抛原来的错误', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps({ startVm: new HyperVOpError('startVm', 'hyperv', 'boom') });
    const err = await hypervStageRunner({ runner, openSerial: async () => new PassThrough() })(stageSpec(dir)).catch((e: unknown) => e);
    expect((err as Error).message).toContain('boom');
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'removeVm']);
  });

  test('串口报 failed：立即失败并删 VM，不导出盘', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps();
    const serial = new PassThrough();
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        setTimeout(() => serial.write('DEEPSEA-BUILD failed pnpm install\n'), 5);
        return serial;
      },
    });
    await expect(run(stageSpec(dir))).rejects.toThrow(/failed pnpm install/);
    expect(calls.map((c) => c.op)).toEqual(['createBuildVm', 'startVm', 'removeVm']);
  });

  test('第一阶段：等过开头的延迟后定时输入 yes；回答窗口内没看到标记就以 timeout 失败并删 VM', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps();
    const run = hypervStageRunner({ runner, pollMs: 5, answerDelayMs: 20, answerIntervalMs: 20, answerWindowMs: 500, openSerial: async () => new PassThrough() });
    const t0 = Date.now();
    const err = await run(stageSpec(dir, { kind: 'base', answerAutoinstall: true, doneMarker: STAGE1_DONE, parentDisk: '' })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HyperVOpError);
    expect((err as HyperVOpError).code).toBe('timeout');
    // 计时器可能比设定早触发 1 毫秒左右，留 10 毫秒
    expect(Date.now() - t0).toBeGreaterThanOrEqual(490);
    const typed = calls.filter((c) => c.op === 'typeText');
    expect(typed.length).toBeGreaterThanOrEqual(2);
    expect(typed[0]!.params).toEqual({ name: 'deepsea-test-1-build-agent', text: 'yes\r' });
    expect(calls.at(-1)!.op).toBe('removeVm');
    expect(calls.some((c) => c.op === 'convertVhd')).toBe(false);
  });

  test('第一阶段：看到 stage1-late 后停止输入，等关机', async () => {
    const dir = makeTempDir('image-stage');
    const { calls, runner } = fakeOps();
    const serial = new PassThrough();
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      answerDelayMs: 0,
      answerIntervalMs: 10,
      openSerial: async () => {
        setTimeout(() => serial.write(`${STAGE1_DONE}\n`), 60);
        return serial;
      },
    });
    await run(stageSpec(dir, { kind: 'base', answerAutoinstall: true, doneMarker: STAGE1_DONE, parentDisk: '' }));
    const ops = calls.map((c) => c.op);
    expect(ops.filter((o) => o === 'typeText').length).toBeGreaterThanOrEqual(1);
    const lastType = ops.lastIndexOf('typeText');
    expect(ops.indexOf('getVmState')).toBeGreaterThan(lastType);
    expect(ops.slice(-2)).toEqual(['convertVhd', 'removeVm']);
  });

  test('删 VM 时报 not_found 不算错', async () => {
    const dir = makeTempDir('image-stage');
    const serial = new PassThrough();
    const { runner } = fakeOps({ removeVm: new HyperVOpError('removeVm', 'not_found', 'gone') });
    const run = hypervStageRunner({
      runner,
      pollMs: 5,
      openSerial: async () => {
        setTimeout(() => serial.write('DEEPSEA-BUILD done\n'), 5);
        return serial;
      },
    });
    await expect(run(stageSpec(dir))).resolves.toEqual({ markers: ['done'] });
  });
});
