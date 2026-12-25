// 端到端测试的资源命名、残留清理、收尾和锁（p3a-vm-infra design.md 决策 10「资源命名和清理」）。
//
// - 命名：测试建的 VM、交换机都叫 `deepsea-test-<运行编号>-<标签>`；VM 根目录是 makeTempDir('hyperv') 建的临时目录。
// - 残留清理：列出 `deepsea-test-` 开头的 VM 和交换机，解析出运行编号；这个运行编号还有 pid 文件里进程活着的临时目录就跳过，
//   否则强制关机、删除。用户建的共用交换机 `deepsea-test-shared-sw` 永远不选。选哪些的逻辑是纯函数 selectStale。
//   VM 目录在临时目录里，由 test-kit 的临时目录清理负责。
// - 收尾：删本次运行的全部 VM 和交换机（共用交换机除外）。镜像缓存不删。
// - 锁：固定路径 `<canonicalTmpdir()>/deepsea-test-hyperv-lock`，mkdirSync（不带 recursive）建成功就算拿到，往里写 pid 文件
//   （格式同 test-kit）。EEXIST 时读 pid：进程还在（或 pid 文件还没写好、不到 60 秒）就等，有期限；进程不在了（或一直没有 pid 文件）
//   就经次级锁 `<锁>.break` 打破旧锁再试。
//   判断逻辑是纯函数 decideLock。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { canonicalTmpdir, getRunId, getRunPid, isProcessAlive, PID_FILE } from '../../../packages/test-kit/src/index.ts';
import { checkRule, RULES } from '../../src/hyperv/validate.ts';
import type { OpRunner } from '../../src/hyperv/vms.ts';

export const TEST_PREFIX = 'deepsea-test-';
/** 用户以管理员身份建的共用交换机（tasks「会停下来找用户的情况」），残留清理和收尾都不删它。 */
export const SHARED_SWITCH = 'deepsea-test-shared-sw';
export const LOCK_DIR_NAME = 'deepsea-test-hyperv-lock';
const RUN_ID_IN_NAME = /^deepsea-test-([a-z0-9]{6,32})-(.+)$/;

/** 本次运行的资源名。不符合 VM 名规则（例如标签太长）时抛错。 */
export function resourceName(label: string, runId: string = getRunId()): string {
  const name = `${TEST_PREFIX}${runId}-${label}`;
  if (!checkRule(RULES.name, name)) throw new Error(`resource name ${JSON.stringify(name)} is not a valid vm name`);
  return name;
}

/** 从资源名里解析运行编号；不是 `deepsea-test-<运行编号>-<标签>` 的返回 undefined。 */
export function runIdOf(name: string): string | undefined {
  return RUN_ID_IN_NAME.exec(name)?.[1];
}

export interface HyperVResource {
  kind: 'vm' | 'switch';
  name: string;
}

/**
 * 选出要删的残留资源（纯函数）：
 * - 不带 `deepsea-test-` 前缀的不选；
 * - 共用交换机 `deepsea-test-shared-sw` 不选；
 * - 名字里解析不出运行编号的不选（不是本项目测试建的，不碰）；
 * - 运行编号在 liveRunIds 里（还有进程活着）的不选；
 * - 其余都选。VM 排在交换机前面（先删接在交换机上的 VM）。
 */
export function selectStale(resources: readonly HyperVResource[], liveRunIds: ReadonlySet<string>): HyperVResource[] {
  const picked = resources.filter((r) => {
    if (!r.name.startsWith(TEST_PREFIX)) return false;
    if (r.kind === 'switch' && r.name === SHARED_SWITCH) return false;
    const id = runIdOf(r.name);
    if (id === undefined) return false;
    return !liveRunIds.has(id);
  });
  return [...picked.filter((r) => r.kind === 'vm'), ...picked.filter((r) => r.kind === 'switch')];
}

/** 选出本次运行的资源（收尾用，纯函数）：运行编号等于 runId 的，共用交换机除外；VM 在前。 */
export function selectOwn(resources: readonly HyperVResource[], runId: string): HyperVResource[] {
  const picked = resources.filter((r) => runIdOf(r.name) === runId && !(r.kind === 'switch' && r.name === SHARED_SWITCH));
  return [...picked.filter((r) => r.kind === 'vm'), ...picked.filter((r) => r.kind === 'switch')];
}

function readPid(file: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
  const pid = Number(raw);
  return /^[0-9]+$/.test(raw) && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** 还有活着的进程的运行编号：扫临时目录下 `deepsea-test-<运行编号>-…` 的目录，读 pid 文件。 */
export function liveRunIds(tmp: string = canonicalTmpdir(), isAlive: (pid: number) => boolean = isProcessAlive): Set<string> {
  const ids = new Set<string>();
  let names: string[];
  try {
    names = readdirSync(tmp);
  } catch {
    return ids;
  }
  for (const n of names) {
    const id = runIdOf(n);
    if (id === undefined || ids.has(id)) continue;
    const pid = readPid(path.join(tmp, n, PID_FILE));
    if (pid !== undefined && isAlive(pid)) ids.add(id);
  }
  return ids;
}

async function listResources(run: OpRunner): Promise<HyperVResource[]> {
  const vms = ((await run('listVms', { prefix: TEST_PREFIX })) ?? []) as { name: string }[];
  const sws = ((await run('listSwitches', { prefix: TEST_PREFIX })) ?? []) as { name: string }[];
  return [...vms.map((v) => ({ kind: 'vm' as const, name: v.name })), ...sws.map((s) => ({ kind: 'switch' as const, name: s.name }))];
}

/**
 * 逐个删：一个删不掉不影响后面的，最后把所有错误一起抛出（AggregateError）。
 * 名字不合 VM 名规则的（比如有人手建的 `deepsea-test-abc123-My VM`）runner 会以 bad_param 拒绝，跳过并记一行日志，
 * 免得残留清理每次都卡在它上面。
 */
async function removeAll(run: OpRunner, picked: readonly HyperVResource[], log: (line: string) => void): Promise<void> {
  const errors: unknown[] = [];
  for (const r of picked) {
    if (!checkRule(RULES.name, r.name)) {
      log(`skipping ${r.kind} ${JSON.stringify(r.name)}: not a valid name`);
      continue;
    }
    log(`removing ${r.kind} ${r.name}`);
    try {
      if (r.kind === 'vm') await run('removeVm', { name: r.name });
      else await run('removeSwitch', { switchName: r.name });
    } catch (err) {
      log(`cannot remove ${r.kind} ${r.name}: ${(err as Error).message}`);
      errors.push(err);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} of ${picked.length} hyper-v test resources could not be removed`);
}

/** 残留清理：删掉运行编号已经没有活进程的 `deepsea-test-` VM 和交换机。返回删了哪些。 */
export async function cleanupStaleResources(run: OpRunner, log: (line: string) => void = () => {}): Promise<HyperVResource[]> {
  const picked = selectStale(await listResources(run), liveRunIds());
  await removeAll(run, picked, log);
  return picked;
}

/** 收尾：删本次运行的全部 VM 和交换机（共用交换机除外）。返回删了哪些。 */
export async function teardownRun(run: OpRunner, runId: string = getRunId(), log: (line: string) => void = () => {}): Promise<HyperVResource[]> {
  const picked = selectOwn(await listResources(run), runId);
  await removeAll(run, picked, log);
  return picked;
}

/** 锁的状态（纯函数的输入）。ageMs 是锁目录建了多久（按修改时间）。 */
export type LockState = { exists: false } | { exists: true; pid: number | undefined; alive: boolean; ageMs: number };

/** 锁目录里一直没有 pid 文件多久算持有者已经崩溃（建目录和写 pid 之间只有一次 writeFileSync）。 */
export const NO_PID_STALE_MS = 60_000;

/**
 * 拿锁时怎么办（纯函数）：
 * - 锁目录不存在：try（去建）；
 * - 存在、进程还在：wait；
 * - 存在、pid 文件读不出：建了不到 NO_PID_STALE_MS（可能刚建还没写）就 wait，超过就 break；
 * - 存在、进程不在了：break（删掉再试）。
 */
export function decideLock(state: LockState): 'try' | 'wait' | 'break' {
  if (!state.exists) return 'try';
  if (state.pid === undefined) return state.ageMs > NO_PID_STALE_MS ? 'break' : 'wait';
  return state.alive ? 'wait' : 'break';
}

function lockState(lockPath: string, isAlive: (pid: number) => boolean): LockState {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false };
    throw err;
  }
  const pid = readPid(path.join(lockPath, PID_FILE));
  return { exists: true, pid, alive: pid !== undefined && isAlive(pid), ageMs: Date.now() - mtimeMs };
}

/**
 * 打破旧锁。两个进程可能同时判定 break：甲删掉旧锁、建好自己的锁之后，乙再按早先的判定删，就删掉了甲刚拿到的锁。
 * 所以先建次级锁 `<锁>.break`（建不成说明别人正在打破，返回让调用方接着等），拿到后重新读一遍状态，
 * 仍是 break 才删，最后删掉次级锁。次级锁本身超过 NO_PID_STALE_MS 还在（打破的进程崩溃了）也删掉。
 */
function breakStaleLock(lockPath: string, isAlive: (pid: number) => boolean): void {
  const breakPath = `${lockPath}.break`;
  try {
    mkdirSync(breakPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    try {
      if (Date.now() - statSync(breakPath).mtimeMs > NO_PID_STALE_MS) rmSync(breakPath, { recursive: true, force: true });
    } catch {
      // 别人刚删掉
    }
    return;
  }
  try {
    if (decideLock(lockState(lockPath, isAlive)) === 'break') rmSync(lockPath, { recursive: true, force: true });
  } finally {
    rmSync(breakPath, { recursive: true, force: true });
  }
}

export interface LockOptions {
  /** 默认 canonicalTmpdir()。 */
  dir?: string;
  /** 等锁的期限，默认 30 分钟（另一组端到端测试可能正在构建镜像）。 */
  timeoutMs?: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  /** 写进 pid 文件的 PID，默认本次运行的主进程。 */
  pid?: number;
}

export interface HyperVLock {
  readonly path: string;
  release(): void;
}

/** 拿宿主机级的 Hyper-V 端到端锁。超时抛错，信息里写明锁被哪个 PID 占着。 */
export async function acquireHyperVLock(options: LockOptions = {}): Promise<HyperVLock> {
  const lockPath = path.join(options.dir ?? canonicalTmpdir(), LOCK_DIR_NAME);
  const timeoutMs = options.timeoutMs ?? 30 * 60_000;
  const pollMs = options.pollMs ?? 2000;
  const isAlive = options.isAlive ?? isProcessAlive;
  const pid = options.pid ?? getRunPid();
  const deadline = Date.now() + timeoutMs;
  let lastHolder: number | undefined;
  for (;;) {
    try {
      mkdirSync(lockPath);
      writeFileSync(path.join(lockPath, PID_FILE), String(pid));
      return {
        path: lockPath,
        release: () => {
          // 只删自己的锁：pid 文件还是自己写的那个
          if (readPid(path.join(lockPath, PID_FILE)) === pid) rmSync(lockPath, { recursive: true, force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const state = lockState(lockPath, isAlive);
    if (state.exists) lastHolder = state.pid;
    const action = decideLock(state);
    if (action === 'try') continue;
    if (action === 'break') {
      breakStaleLock(lockPath, isAlive);
      if (!existsSync(lockPath)) continue;
    }
    if (Date.now() + pollMs > deadline) {
      throw new Error(`the Hyper-V e2e lock ${lockPath} is held by pid ${lastHolder ?? 'unknown (no pid file yet)'}; waited ${timeoutMs} ms`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
