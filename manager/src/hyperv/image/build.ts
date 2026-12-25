// 镜像构建的编排（p3a-vm-infra design.md 决策 7；vm-image「下载的安装介质和运行时先校验哈希」
// 「镜像按构建输入的内容哈希命名和缓存」）。
//
// 三个产物，各自按自己的输入算哈希：
// - base-<哈希>.vhdx：第一阶段，Ubuntu ISO 加 autoinstall 装出的基础系统。输入：Ubuntu ISO、manager/hyperv/autoinstall/ 下的文件。
// - agent-<哈希>.vhdx：第二阶段，以 base 为父盘装 Node、中转端和 claude，合并成独立的盘。
//   输入：base 的全部输入、Node 包、manager/hyperv/provision/agent/、manager/hyperv/guest/agent/ 下的文件、中转端包。
// - router-<哈希>.vhdx：第二阶段，以 base 为父盘装 nftables、dnsmasq 和路由脚本。
//   输入：base 的全部输入、manager/hyperv/provision/router/、manager/hyperv/guest/router/ 下的文件、生成的 dnsmasq 配置。
// 产物旁边是 `<kind>-<哈希>.manifest.json`。两个文件都在才算缓存命中；命中时不下载、不启动构建 VM。
// 产物先写在阶段的工作目录里，做完后改名到缓存目录，再写清单（也是先写 .tmp 再改名），两个都设只读。
// 要构建时，先把用到的下载全部校验完，再启动构建 VM。
// 缓存目录下：downloads/ 下载的文件；logs/ 每个阶段的串口日志（失败时看它）；work/ 阶段的工作目录（阶段结束就删）。
//
// 每个阶段的 Hyper-V 操作经 StageRunner（默认 hyperv-stage.ts 的实现），测试换成假的。
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildIso } from '../iso9660.ts';
import type { IsoFile } from '../iso9660.ts';
import { dnsmasqConf } from '../router-config.ts';
import { agentPackageEntries } from './agent-package.ts';
import { ensureDownloaded } from './download.ts';
import type { Downloader } from './download.ts';
import { inputHash, sha256Hex } from './hash.ts';
import type { HashInput } from './hash.ts';
import { hypervStageRunner } from './hyperv-stage.ts';
import { HYPERV_DIR, NODE_TARBALL, NODE_VERSION, PNPM_VERSION, UBUNTU_ISO } from './inputs.ts';
import type { DownloadItem } from './inputs.ts';
import { buildTar } from './tar.ts';
import type { TarEntry } from './tar.ts';

export type ImageKind = 'base' | 'agent' | 'router';

/** 交给 StageRunner 的一个阶段。 */
export interface StageSpec {
  kind: ImageKind;
  /** 构建 VM 的名字。 */
  vmName: string;
  /** 这个阶段的工作目录（已存在、空的）：构建 VM 的配置、工作盘都放在这里，阶段结束后由调用方删掉。 */
  workDir: string;
  /** 第一阶段：空字符串，新建 diskGiB 大小的空盘；第二阶段：父盘（base 的产物）。 */
  parentDisk: string;
  diskGiB: number;
  /** 依次挂上的 ISO：第一阶段是 Ubuntu ISO 和 autoinstall seed；第二阶段是 provisioning seed。 */
  dvds: string[];
  /** 为 true 时定时经虚拟键盘输入 `yes` 加回车，回答 `Continue with autoinstall?`（第一阶段）。 */
  answerAutoinstall: boolean;
  /** 串口上出现这一行（完整的行，带 `DEEPSEA-BUILD ` 前缀）就算这个阶段的脚本做完了（之后 VM 自己关机）。 */
  doneMarker: string;
  /** 从开机到 VM 关机的总期限。 */
  timeoutMs: number;
  /** 串口的全部输出写到这个文件（失败时保留，路径写进错误信息）。 */
  serialLog: string;
  /** 做完后把独立的（不依赖父盘的）动态盘写到这里。 */
  outputDisk: string;
  /** 执行器在把工作盘合成独立的盘之前调用（进度的 convert，p3b-vm-access design.md 决策 3）。 */
  onConvert?: () => void;
}

/** 构建的进度（p3b-vm-access design.md 决策 3）。 */
export type BuildPhase = 'download' | 'install' | 'provision' | 'convert' | 'done';
export interface BuildProgress {
  kind: ImageKind;
  phase: BuildPhase;
}

export interface StageResult {
  /** 串口上带 `DEEPSEA-BUILD ` 前缀的行（去掉前缀）。 */
  markers: string[];
}

/** 跑一个阶段：建构建 VM、开机、等 doneMarker 和关机、导出盘、删构建 VM。失败抛错。 */
export type StageRunner = (spec: StageSpec) => Promise<StageResult>;

/** 产物旁边的清单。 */
export interface ImageManifest {
  kind: ImageKind;
  /** 输入哈希，16 位十六进制。 */
  hash: string;
  /** 产物文件名，例如 agent-0123456789abcdef.vhdx。 */
  file: string;
  ubuntuIso: string;
  /** agent 镜像：VM 里 `node --version` 的输出。 */
  nodeVersion?: string;
  /** agent 镜像：VM 里 `claude --version` 的输出。 */
  claudeVersion?: string;
  /** agent 镜像：claude 设置里的 autoUpdatesChannel（只会是 stable，否则构建失败）。 */
  claudeChannel?: string;
  /** 参与哈希的每项输入。 */
  inputs: { name: string; sha256: string }[];
  /** ISO 8601。 */
  builtAt: string;
}

export interface BuiltImage {
  kind: ImageKind;
  path: string;
  manifestPath: string;
  manifest: ImageManifest;
  /** 这次是缓存命中（没有构建）。 */
  cached: boolean;
}

export interface BuildImagesOptions {
  /** 缓存目录（已存在或可创建）：downloads/ 放下载的文件，产物和清单直接放在下面。 */
  cacheDir: string;
  /** 要的产物，默认 ['agent', 'router']（base 按需构建）。 */
  kinds?: ('agent' | 'router')[];
  /** 下载函数，默认 httpDownload。 */
  download?: Downloader;
  /** 换掉写死的下载项（inputs.ts 的 UBUNTU_ISO、NODE_TARBALL），测试用自己的内容和哈希。 */
  items?: { ubuntuIso?: DownloadItem; node?: DownloadItem };
  /** 阶段执行，默认 Hyper-V 的实现。 */
  stageRunner?: StageRunner;
  /** 构建 VM 的名字，默认 `deepsea-build-<哈希>-<阶段>`。测试里给 `deepsea-test-<运行编号>-build-<阶段>`。 */
  buildVmName?: (kind: ImageKind, hash: string) => string;
  /** manager/hyperv 目录（autoinstall、provision、guest），默认仓库里的。 */
  hypervDir?: string;
  /** 中转端包的文件，默认从仓库里按 inputs.ts 的 isAgentPackageFile 取 `git ls-files` 列出的文件。 */
  agentPackage?: () => Promise<TarEntry[]>;
  log?: (line: string) => void;
  /**
   * 重建序号（p3b-vm-access design.md 决策 3）：非负整数，默认 0。大于 0 时作为输入 `generated:salt` 进 agent 镜像的哈希，
   * 出一个新文件名的 agent 镜像；0 不加这项输入，哈希和以前一样。base、router 不受影响。
   */
  salt?: number;
  /** 进度：要下载、开始各阶段、合成盘、产物放好时调用。缓存命中的产物不报。失败的阶段之后不再报。 */
  onProgress?: (e: BuildProgress) => void;
}

export class ImageBuildError extends Error {
  override name = 'ImageBuildError';
}

/** 串口行的前缀。 */
export const MARKER_PREFIX = 'DEEPSEA-BUILD ';
/** 第一阶段 late-commands 写出的标记、第二阶段脚本做完时写出的标记（完整的串口行）。 */
export const STAGE1_DONE = `${MARKER_PREFIX}stage1-late`;
export const STAGE2_DONE = `${MARKER_PREFIX}done`;
/** 第二阶段脚本出错时写出 `DEEPSEA-BUILD failed <原因>`。 */
export const FAILED_MARKER = 'failed';
/** agent 镜像的清单行：`DEEPSEA-BUILD manifest {"claudeVersion":...,"nodeVersion":...,"autoUpdatesChannel":...}`。 */
export const MANIFEST_MARKER = 'manifest ';
/** agent 镜像里 claude 必须走的更新通道（vm-image「claude 走 stable 通道」）。 */
export const CLAUDE_CHANNEL = 'stable';

/** 构建盘的大小。第二阶段是差分盘，大小跟父盘。 */
export const BUILD_DISK_GIB = 16;
/**
 * 构建器版本号，和 BUILD_DISK_GIB 一起作为输入 `generated:build-params` 进哈希（design.md 决策 7「输入和缓存」）。
 * 改了不在 autoinstall、provision、guest 文件里的构建步骤（阶段执行器、导出参数、打包规则等）就加一，三个产物都换文件名。
 */
export const IMAGE_BUILDER_VERSION = 1;

/** 输入 `generated:build-params` 的内容。 */
export function buildParamsText(): string {
  return `${JSON.stringify({ builderVersion: IMAGE_BUILDER_VERSION, diskGiB: BUILD_DISK_GIB })}\n`;
}
/** 第一阶段：40 分钟内回答 autoinstall（tasks.md 会停下来的情况），安装本身再留 30 分钟。 */
export const STAGE1_TIMEOUT_MS = 70 * 60_000;
export const STAGE2_TIMEOUT_MS = 45 * 60_000;

/** 第二阶段 seed 里的文件名。 */
export const GUEST_TAR = 'guest.tar';
export const AGENT_TAR = 'agent.tar';
export const BUILD_ENV = 'build.env';
export const DNSMASQ_CONF = 'dnsmasq.conf';

/** 产物和清单的文件名。 */
export function imageFileName(kind: ImageKind, hash: string): string {
  return `${kind}-${hash}.vhdx`;
}
export function manifestFileName(kind: ImageKind, hash: string): string {
  return `${kind}-${hash}.manifest.json`;
}

/** 一个阶段要放进 seed 的文件，以及参与哈希的输入（不含父阶段的）。 */
interface StageMaterial {
  seedFiles: IsoFile[];
  inputs: HashInput[];
}

/** 列出 dir 下的普通文件（不进子目录：seed ISO 只有根目录）。有子目录或符号链接时抛错。 */
function listFlat(dir: string): { name: string; data: Buffer }[] {
  const out: { name: string; data: Buffer }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = lstatSync(full);
    if (!st.isFile()) throw new ImageBuildError(`${full} is not a regular file (seed files must be flat)`);
    out.push({ name, data: readFileSync(full) });
  }
  return out;
}

/** 递归列出 dir 下的普通文件，路径相对 dir、`/` 分隔。跳过符号链接。 */
function listTree(dir: string, prefix = ''): TarEntry[] {
  const out: TarEntry[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix === '' ? name : `${prefix}/${name}`;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) out.push(...listTree(full, rel));
    else if (st.isFile()) out.push({ path: rel, data: readFileSync(full) });
  }
  return out;
}

function fileInputs(sub: string, files: readonly { path: string; data: Uint8Array }[]): HashInput[] {
  return files.map((f) => ({ name: `file:${sub}/${f.path}`, sha256: sha256Hex(f.data) }));
}

function buildEnv(nodeName: string): string {
  return `NODE_TARBALL=${nodeName}\nNODE_VERSION=${NODE_VERSION}\nPNPM_VERSION=${PNPM_VERSION}\n`;
}

function stripPrefix(line: string): string {
  return line.startsWith(MARKER_PREFIX) ? line.slice(MARKER_PREFIX.length) : line;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 从 agent 阶段的 markers 里取清单行。 */
export function parseManifestMarker(
  markers: readonly string[],
): { claudeVersion: string; nodeVersion: string; autoUpdatesChannel: string | undefined } | undefined {
  for (const m of markers) {
    if (!m.startsWith(MANIFEST_MARKER)) continue;
    let v: unknown;
    try {
      v = JSON.parse(m.slice(MANIFEST_MARKER.length));
    } catch {
      return undefined;
    }
    if (typeof v !== 'object' || v === null) return undefined;
    const { claudeVersion, nodeVersion, autoUpdatesChannel } = v as Record<string, unknown>;
    if (typeof claudeVersion !== 'string' || typeof nodeVersion !== 'string' || claudeVersion === '' || nodeVersion === '') return undefined;
    return { claudeVersion, nodeVersion, autoUpdatesChannel: typeof autoUpdatesChannel === 'string' ? autoUpdatesChannel : undefined };
  }
  return undefined;
}

function removeFile(p: string): void {
  if (!existsSync(p)) return;
  chmodSync(p, 0o644);
  rmSync(p, { force: true });
}

/** 读缓存：产物和清单都在、清单里的哈希和文件名对得上才算命中。 */
function readCached(cacheDir: string, kind: ImageKind, hash: string): BuiltImage | undefined {
  const imagePath = path.join(cacheDir, imageFileName(kind, hash));
  const manifestPath = path.join(cacheDir, manifestFileName(kind, hash));
  if (!existsSync(imagePath) || !existsSync(manifestPath)) return undefined;
  let manifest: ImageManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ImageManifest;
  } catch {
    return undefined;
  }
  if (manifest.kind !== kind || manifest.hash !== hash || manifest.file !== imageFileName(kind, hash)) return undefined;
  return { kind, path: imagePath, manifestPath, manifest, cached: true };
}

/**
 * 构建（或从缓存取）镜像。返回要的每个产物（加上用到的 base）。
 * 下载的文件哈希不对时抛 ImageInputError（不启动构建 VM）；阶段失败时抛 ImageBuildError，信息里有串口日志的位置。
 */
export async function buildImages(options: BuildImagesOptions): Promise<Record<ImageKind, BuiltImage | undefined>> {
  const cacheDir = path.resolve(options.cacheDir);
  const kinds = [...new Set(options.kinds ?? (['agent', 'router'] as const))];
  const iso = options.items?.ubuntuIso ?? UBUNTU_ISO;
  const node = options.items?.node ?? NODE_TARBALL;
  const hypervDir = options.hypervDir ?? HYPERV_DIR;
  const log = options.log ?? (() => {});
  // 默认的阶段执行器用同一个日志，构建 VM 的开机、串口标记、关机、导出也记下来
  const runner = options.stageRunner ?? hypervStageRunner({ log });
  const vmName = options.buildVmName ?? ((kind, hash) => `deepsea-build-${hash}-${kind}`);
  const downloadsDir = path.join(cacheDir, 'downloads');
  const salt = options.salt ?? 0;
  if (!Number.isSafeInteger(salt) || salt < 0) throw new ImageBuildError('salt must be a non-negative integer');
  const progress = (kind: ImageKind, phase: BuildPhase): void => options.onProgress?.({ kind, phase });
  mkdirSync(cacheDir, { recursive: true });

  // 各阶段的材料和输入。下载的文件只按写死的哈希参与，不读文件：缓存命中时不必下载。
  const autoinstall = listFlat(path.join(hypervDir, 'autoinstall'));
  const baseInputs: HashInput[] = [
    { name: `iso:${iso.name}`, sha256: iso.sha256 },
    { name: 'generated:build-params', sha256: sha256Hex(buildParamsText()) },
    ...fileInputs('autoinstall', autoinstall.map((f) => ({ path: f.name, data: f.data }))),
  ];
  const baseHash = inputHash(baseInputs);

  const stage2 = async (kind: 'agent' | 'router'): Promise<StageMaterial> => {
    const provision = listFlat(path.join(hypervDir, 'provision', kind));
    const guest = listTree(path.join(hypervDir, 'guest', kind));
    const guestTar = buildTar(guest.map((e) => ({ ...e, mode: isScript(e.data) ? 0o755 : 0o644 })));
    const seedFiles: IsoFile[] = [...provision, { name: GUEST_TAR, data: guestTar }];
    const inputs: HashInput[] = [
      ...fileInputs(`provision/${kind}`, provision.map((f) => ({ path: f.name, data: f.data }))),
      ...fileInputs(`guest/${kind}`, guest),
    ];
    if (kind === 'agent') {
      const pkg = await (options.agentPackage ?? (() => agentPackageEntries()))();
      const agentTar = buildTar(pkg);
      const env = Buffer.from(buildEnv(node.name));
      seedFiles.push({ name: AGENT_TAR, data: agentTar }, { name: BUILD_ENV, data: env });
      inputs.push(
        { name: `node:${node.name}`, sha256: node.sha256 },
        { name: 'agent-package', sha256: sha256Hex(agentTar) },
        { name: `generated:${BUILD_ENV}`, sha256: sha256Hex(env) },
      );
      // 重建序号：0 不加，哈希和加这个选项之前一样
      if (salt > 0) inputs.push({ name: 'generated:salt', sha256: sha256Hex(`${salt}\n`) });
    } else {
      const conf = Buffer.from(dnsmasqConf());
      seedFiles.push({ name: DNSMASQ_CONF, data: conf });
      inputs.push({ name: `generated:${DNSMASQ_CONF}`, sha256: sha256Hex(conf) });
    }
    return { seedFiles, inputs: [...baseInputs, ...inputs] };
  };

  const materials = new Map<'agent' | 'router', StageMaterial & { hash: string }>();
  for (const kind of kinds) {
    const m = await stage2(kind);
    materials.set(kind, { ...m, hash: inputHash(m.inputs) });
  }

  const result: Record<ImageKind, BuiltImage | undefined> = { base: undefined, agent: undefined, router: undefined };
  const toBuild: ('agent' | 'router')[] = [];
  for (const kind of kinds) {
    const cached = readCached(cacheDir, kind, materials.get(kind)!.hash);
    if (cached !== undefined) {
      log(`image ${kind}: cached ${cached.path}`);
      result[kind] = cached;
    } else {
      toBuild.push(kind);
    }
  }
  const cachedBase = readCached(cacheDir, 'base', baseHash);
  if (cachedBase !== undefined) result.base = cachedBase;
  if (toBuild.length === 0) return result;

  // 先把要用的下载全部校验完，再启动任何构建 VM。
  let isoPath = '';
  if (cachedBase === undefined) {
    progress('base', 'download');
    isoPath = await ensureDownloaded(iso, downloadsDir, options.download);
  }
  if (toBuild.includes('agent')) {
    progress('agent', 'download');
    await ensureDownloaded(node, downloadsDir, options.download);
  }
  const nodePath = path.join(downloadsDir, node.name);

  const runStage = async (
    kind: ImageKind,
    hash: string,
    inputs: HashInput[],
    seedFiles: IsoFile[],
    stage: Pick<StageSpec, 'parentDisk' | 'answerAutoinstall' | 'doneMarker' | 'timeoutMs'> & { isoFirst?: string },
  ): Promise<BuiltImage> => {
    const stem = `${kind}-${hash}`;
    const workDir = path.join(cacheDir, 'work', stem);
    const logsDir = path.join(cacheDir, 'logs');
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    const seedPath = path.join(workDir, 'seed.iso');
    writeFileSync(seedPath, buildIso({ volumeId: 'CIDATA', files: seedFiles }));
    const spec: StageSpec = {
      kind,
      vmName: vmName(kind, hash),
      workDir,
      parentDisk: stage.parentDisk,
      diskGiB: BUILD_DISK_GIB,
      dvds: stage.isoFirst === undefined ? [seedPath] : [stage.isoFirst, seedPath],
      answerAutoinstall: stage.answerAutoinstall,
      doneMarker: stage.doneMarker,
      timeoutMs: stage.timeoutMs,
      serialLog: path.join(logsDir, `${stem}.serial.log`),
      outputDisk: path.join(workDir, 'output.vhdx'),
      onConvert: () => progress(kind, 'convert'),
    };
    log(`image ${kind}: building ${imageFileName(kind, hash)} with VM ${spec.vmName}`);
    progress(kind, kind === 'base' ? 'install' : 'provision');
    const fail = (why: string): ImageBuildError => new ImageBuildError(`build of ${kind} image failed: ${why}; serial log: ${spec.serialLog}`);
    try {
      let stageResult: StageResult;
      try {
        stageResult = await runner(spec);
      } catch (err) {
        throw fail(errorMessage(err));
      }
      const markers = stageResult.markers.map(stripPrefix);
      const failed = markers.find((m) => m === FAILED_MARKER || m.startsWith(`${FAILED_MARKER} `));
      if (failed !== undefined) throw fail(`guest reported "${failed}"`);
      if (!markers.includes(stripPrefix(spec.doneMarker))) throw fail(`no "${spec.doneMarker}" on the serial console`);
      if (!existsSync(spec.outputDisk)) throw fail('the stage produced no disk');
      const manifest: ImageManifest = {
        kind,
        hash,
        file: imageFileName(kind, hash),
        ubuntuIso: iso.name,
        inputs: [...inputs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
        builtAt: new Date().toISOString(),
      };
      if (kind === 'agent') {
        const versions = parseManifestMarker(markers);
        if (versions === undefined) throw fail('no valid "DEEPSEA-BUILD manifest" line on the serial console');
        // provision.sh 自己也断言过；这里是第二道：claude 的设置不在 stable 通道就不出镜像
        if (versions.autoUpdatesChannel !== CLAUDE_CHANNEL) throw fail(`claude autoUpdatesChannel is not "${CLAUDE_CHANNEL}"`);
        manifest.nodeVersion = versions.nodeVersion;
        manifest.claudeVersion = versions.claudeVersion;
        manifest.claudeChannel = versions.autoUpdatesChannel;
      }
      // 先放产物再放清单：两个都在才算命中，中途失败只留下一个不算数的产物。
      const imagePath = path.join(cacheDir, manifest.file);
      const manifestPath = path.join(cacheDir, manifestFileName(kind, hash));
      removeFile(manifestPath);
      removeFile(imagePath);
      renameSync(spec.outputDisk, imagePath);
      chmodSync(imagePath, 0o444);
      const tmpManifest = `${manifestPath}.tmp`;
      writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`);
      renameSync(tmpManifest, manifestPath);
      chmodSync(manifestPath, 0o444);
      log(`image ${kind}: built ${imagePath}`);
      progress(kind, 'done');
      return { kind, path: imagePath, manifestPath, manifest, cached: false };
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch (err) {
        log(`image ${kind}: cannot remove ${workDir}: ${errorMessage(err)}`);
      }
    }
  };

  if (result.base === undefined) {
    result.base = await runStage(
      'base',
      baseHash,
      baseInputs,
      autoinstall,
      { parentDisk: '', answerAutoinstall: true, doneMarker: STAGE1_DONE, timeoutMs: STAGE1_TIMEOUT_MS, isoFirst: isoPath },
    );
  }
  for (const kind of toBuild) {
    const m = materials.get(kind)!;
    const seedFiles = kind === 'agent' ? [...m.seedFiles, { name: node.name, data: readFileSync(nodePath) }] : m.seedFiles;
    result[kind] = await runStage(kind, m.hash, m.inputs, seedFiles, {
      parentDisk: result.base.path,
      answerAutoinstall: false,
      doneMarker: STAGE2_DONE,
      timeoutMs: STAGE2_TIMEOUT_MS,
    });
  }
  return result;
}

/** 以 `#!` 开头的文件打包时给 0755。 */
function isScript(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x23 && data[1] === 0x21;
}
