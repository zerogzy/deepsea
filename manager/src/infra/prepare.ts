// 启动时的准备：镜像（p3b-vm-access design.md 决策 3；网络部分在第 10 组）。
//
// serve 起好监听之后在后台跑，不挡住启动；状态只在内存里，GET /admin/api/infra 显示。
// - 镜像：checking → building {kind, phase, startedAt} → ready {agent, router} 或 failed {error, at}。
//   1. 调 P3a 的 buildImages({ cacheDir, salt, onProgress })；输入没变时它直接返回缓存里的产物；
//   2. 缓存里没有时开始构建，期间 readiness() 回 image_building；
//   3. 成功后把两个镜像的文件名、哈希、claude 版本和时间记进 settings 表的 infra.image（不是后台能改的设置项，
//      resolveSettings 不认识它）；
//   4. 失败：failed，记告警 image_build_failed（带错误信息），readiness() 回 image_failed，不自动重试。
// - 重新构建：上次失败时原样再构建一次；上次成功时 infra.imageSalt 加 1 再构建（出一个新文件名的 agent 镜像）；
//   正在构建时回 busy。旧镜像不删。
// - 同一个缓存目录同一时间只构建一次：进程内只有一个构建；缓存目录里的 build.lock 写着 PID，
//   锁着的进程还在时不构建（failed，错误里有那个 PID），不在了就接管；构建结束删锁。
// - 不在 git 检出里（列不出中转端包的文件）：failed，错误写明"管理端要在 git 检出的仓库里运行"。
// - readiness()：镜像 ready 且网络 ready 才是 {ok: true}；PowerShell 或 Hyper-V 模块不可用时 hyperv_unavailable。
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Clock } from '../clock.ts';
import { agentPackageEntries, gitLsFiles } from '../hyperv/image/agent-package.ts';
import { buildImages } from '../hyperv/image/build.ts';
import type { BuildImagesOptions, BuildPhase, BuiltImage, ImageKind } from '../hyperv/image/build.ts';
import { REPO_ROOT } from '../hyperv/image/inputs.ts';
import type { Logger } from '../log.ts';
import type { Store } from '../store/index.ts';
import type { Readiness } from '../vm/provider.ts';
import type { InfraView } from '../vm/hyperv-provider.ts';

/** 一个镜像产物（GET infra 里显示的部分）。 */
export interface ImageInfo {
  /** 文件名，例如 agent-0123456789abcdef.vhdx。 */
  file: string;
  /** 输入哈希。 */
  hash: string;
  /** agent 镜像里 `claude --version` 的输出；路由镜像为 null。 */
  claudeVersion: string | null;
  /** 构建时间（ISO 8601）。 */
  builtAt: string;
}

export type ImageState =
  | { state: 'checking' }
  | { state: 'building'; kind: ImageKind; phase: BuildPhase; startedAt: string }
  | { state: 'ready'; agent: ImageInfo; router: ImageInfo }
  | { state: 'failed'; error: string; at: string };

/** 镜像构建锁的文件名（在缓存目录里）。 */
export const BUILD_LOCK_FILE = 'build.lock';

/** 不在 git 检出里时的错误信息。 */
export const NOT_GIT_CHECKOUT_ERROR = '管理端要在 git 检出的仓库里运行（列不出中转端包的文件）';

/** settings 表里的内部状态（不是后台的设置项）。 */
export const INFRA_IMAGE_KEY = 'infra.image';
export const INFRA_IMAGE_SALT_KEY = 'infra.imageSalt';

export interface InfraPreparerOptions {
  store: Store;
  clock: Clock;
  logger: Logger;
  /** 镜像缓存目录（不存在时建出来）。 */
  cacheDir: string;
  /** 仓库根目录：中转端包用 git ls-files 列文件，默认管理端代码所在的仓库。列不出来时镜像 failed（不在 git 检出里）。 */
  repoRoot?: string;
  /**
   * buildImages 的可注入部分：测试给假的 stageRunner、download、items、hypervDir，也可以给 agentPackage（给了就不按 repoRoot 列文件）。
   * cacheDir、salt、onProgress 由这里给。
   */
  build?: Omit<BuildImagesOptions, 'cacheDir' | 'salt' | 'onProgress'>;
  /** 查 PID 还在不在，默认 process.kill(pid, 0)。 */
  pidAlive?: (pid: number) => boolean;
  /** PowerShell 和 Hyper-V 模块能不能用；默认能（P3a 的 runner 会在第一次调用时报错）。 */
  hypervAvailable?: () => boolean;
}

export interface InfraPreparer extends InfraView {
  /** 开始后台准备（只调一次）。 */
  start(): void;
  /** 镜像的当前状态。 */
  image(): ImageState;
  /** 重新构建；正在构建时为 'busy'。 */
  rebuildImage(): 'started' | 'busy';
  readiness(): Readiness;
  /** 等当前的准备或构建结束（关闭和测试用）。 */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** GET /admin/api/infra 的镜像部分（时间都是 ISO 字符串）。网络、公网地址、防火墙、中转端包版本由第 10、15、17 组加。 */
export interface InfraImageResponse {
  image: ImageState;
}

/** 存进 settings 表 infra.image 的内容。 */
export interface StoredImages {
  agent: ImageInfo & { path: string };
  router: ImageInfo & { path: string };
}

/** 默认的进程存活检查：signal 0 不发信号，只查权限和存在（EPERM 说明进程在、只是不是我们的）。 */
export function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 构建锁被别的进程占着。 */
class BuildLockedError extends Error {
  constructor(pid: number, file: string) {
    super(`镜像缓存正被进程 ${pid} 构建（锁文件 ${file}），等它结束后在后台点"重新构建"`);
    this.name = 'BuildLockedError';
  }
}

function info(b: BuiltImage): ImageInfo & { path: string } {
  return {
    file: b.manifest.file,
    hash: b.manifest.hash,
    claudeVersion: b.manifest.claudeVersion ?? null,
    builtAt: b.manifest.builtAt,
    path: b.path,
  };
}

const publicInfo = ({ file, hash, claudeVersion, builtAt }: ImageInfo): ImageInfo => ({ file, hash, claudeVersion, builtAt });

export function createInfraPreparer(options: InfraPreparerOptions): InfraPreparer {
  const { store, clock, logger, cacheDir } = options;
  const pidAlive = options.pidAlive ?? defaultPidAlive;
  const hypervAvailable = options.hypervAvailable ?? (() => true);
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const lockFile = path.join(cacheDir, BUILD_LOCK_FILE);
  // 列不出中转端包的文件（不是 git 检出、没有 git）：错误信息换成固定的一句
  const agentPackage =
    options.build?.agentPackage ??
    (async () => {
      let files: string[];
      try {
        files = gitLsFiles(repoRoot);
      } catch {
        throw new Error(NOT_GIT_CHECKOUT_ERROR);
      }
      return agentPackageEntries(repoRoot, () => files);
    });
  const iso = (): string => new Date(clock.now()).toISOString();

  let state: ImageState = { state: 'checking' };
  let images: StoredImages | undefined;
  let running: Promise<void> | undefined;
  let closed = false;

  const settings = (): Record<string, unknown> => store.settings.all();
  const salt = (): number => {
    const v = settings()[INFRA_IMAGE_SALT_KEY];
    return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0;
  };

  /** 拿锁：没有锁就建；锁里的进程还在就抛 BuildLockedError；不在了（或内容不是 PID）就接管。 */
  const acquireLock = (): void => {
    mkdirSync(cacheDir, { recursive: true });
    try {
      writeFileSync(lockFile, `${process.pid}\n`, { flag: 'wx' });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const text = readFileSync(lockFile, 'utf8').trim();
    const pid = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : undefined;
    if (pid !== undefined && pid !== process.pid && pidAlive(pid)) throw new BuildLockedError(pid, lockFile);
    const tmp = `${lockFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${process.pid}\n`);
    renameSync(tmp, lockFile);
    logger.warn('image_build_lock_taken_over', { stalePid: pid ?? null });
  };
  const releaseLock = (): void => {
    try {
      if (readFileSync(lockFile, 'utf8').trim() === String(process.pid)) rmSync(lockFile, { force: true });
    } catch {
      // 锁已经不在
    }
  };

  const fail = (err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    state = { state: 'failed', error, at: iso() };
    logger.error('image_build_failed', { errorName: err instanceof Error ? err.name : typeof err });
    if (closed) return;
    store.alerts.insert({ at: clock.now(), kind: 'image_build_failed', vmId: null, subAccountId: null, source: null, detail: { error } });
  };

  const run = async (): Promise<void> => {
    state = { state: 'checking' };
    let locked = false;
    let startedAt: string | undefined;
    try {
      const built = await buildImages({
        ...options.build,
        agentPackage,
        cacheDir,
        salt: salt(),
        onProgress: (e) => {
          // 第一个进度事件说明缓存没命中、要构建：这时才拿锁（同步，拿不到就让 buildImages 失败）
          if (!locked) {
            acquireLock();
            locked = true;
            startedAt = iso();
            logger.info('image_build_started', {});
          }
          if (e.phase !== 'done') state = { state: 'building', kind: e.kind, phase: e.phase, startedAt: startedAt! };
        },
      });
      if (built.agent === undefined || built.router === undefined) throw new Error('image build returned no agent or router image');
      images = { agent: info(built.agent), router: info(built.router) };
      state = { state: 'ready', agent: publicInfo(images.agent), router: publicInfo(images.router) };
      logger.info('image_ready', { agent: images.agent.file, router: images.router.file, built: locked });
      if (!closed) store.settings.setMany({ [INFRA_IMAGE_KEY]: images });
    } catch (err) {
      images = undefined;
      fail(err);
    } finally {
      if (locked) releaseLock();
    }
  };

  const startRun = (): void => {
    running = run().finally(() => {
      running = undefined;
    });
  };

  return {
    start() {
      if (running === undefined && state.state === 'checking') startRun();
    },
    image: () => state,
    rebuildImage() {
      if (running !== undefined) return 'busy';
      // 上次成功：重建序号加 1，出一个新的 agent 镜像；上次失败：原样再来一次
      if (state.state === 'ready') store.settings.setMany({ [INFRA_IMAGE_SALT_KEY]: salt() + 1 });
      startRun();
      return 'started';
    },
    readiness(): Readiness {
      if (!hypervAvailable()) return { ok: false, error: 'hyperv_unavailable' };
      if (state.state === 'ready') return { ok: true };
      if (state.state === 'failed') return { ok: false, error: 'image_failed' };
      return { ok: false, error: 'image_building' };
    },
    agentImage: () => (state.state === 'ready' && images !== undefined ? images.agent.path : null),
    async idle() {
      while (running !== undefined) await running;
    },
    async close() {
      // 不等正在跑的构建（真的构建要几十分钟、停不下来）：之后的结果不再写库
      closed = true;
    },
  };
}
