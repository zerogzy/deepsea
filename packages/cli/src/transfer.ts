// 文件和流式执行的子命令：upload、download、ls、exec --stream（p1b design.md 决策 14，约定见 main.ts 文件头）。
// 每个子命令分两步：prepare 在连接之前做本地检查（本地文件读不出来、本地目标已存在时不连接）；run 连上之后执行。
// 远端的错误（RpcCallError、ClientError）抛给 main 统一打印；本地的问题在这里打印。
import { randomBytes } from 'node:crypto';
import { link, lstat, open, rename, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { partFileName } from '@deepsea/protocol';
import type { FsEntry, FsEntryType } from '@deepsea/protocol';
import type { DeepSeaClient } from '@deepsea/client-core';
import type { Command } from './args.ts';
import { cleanLine, escapeName } from './sanitize.ts';

/** 按 Ctrl+C 后等中转端回应 CANCEL 的终止帧最多这么久（决策 14）。 */
export const CANCEL_WAIT_MS = 5000;
export const INTERRUPTED_EXIT_CODE = 130;

function say(text: string): void {
  process.stderr.write(`deepsea: ${text}\n`);
}

/** 连上之后要做的事；返回退出码。 */
export type Run = (client: DeepSeaClient) => Promise<number>;

/** 本地检查失败时直接给出退出码（已打印原因），否则给出 run。 */
export type Prepared = { code: number } | { run: Run };

interface Cancellable {
  cancel(): void;
  closed: Promise<void>;
}

/**
 * Ctrl+C：取消流，等终止帧（最多 CANCEL_WAIT_MS）后以 130 退出。流还没打开时先记下，打开后立即取消。
 * 用完调 dispose 解除监听。
 */
class Interrupt {
  fired = false;
  private handle: Cancellable | undefined;
  private readonly onSigint = (): void => {
    if (this.fired) return;
    this.fired = true;
    this.handle?.cancel();
  };

  constructor() {
    process.on('SIGINT', this.onSigint);
  }

  attach(handle: Cancellable): void {
    this.handle = handle;
    if (this.fired) handle.cancel();
  }

  async settle(): Promise<number> {
    if (this.handle !== undefined) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.handle.closed, new Promise<void>((r) => (timer = setTimeout(r, CANCEL_WAIT_MS)))]);
      clearTimeout(timer);
    }
    return INTERRUPTED_EXIT_CODE;
  }

  dispose(): void {
    process.off('SIGINT', this.onSigint);
  }
}

/** 本地文件读写出错（区别于远端的错误）。 */
class LocalError extends Error {
  override name = 'LocalError';
}

// ---------- upload ----------

export async function prepareUpload(cmd: Extract<Command, { kind: 'upload' }>): Promise<Prepared> {
  let fh: FileHandle;
  try {
    fh = await open(cmd.local, 'r');
    if (!(await fh.stat()).isFile()) {
      await fh.close();
      throw new Error('not a file');
    }
  } catch {
    say('cannot read local file');
    return { code: 1 };
  }
  return { run: (client) => runUpload(client, cmd, fh) };
}

async function* readLocal(fh: FileHandle): AsyncGenerator<Uint8Array> {
  const rs = fh.createReadStream({ autoClose: false });
  try {
    for await (const chunk of rs) yield chunk as Buffer;
  } catch {
    throw new LocalError('cannot read local file');
  } finally {
    rs.destroy();
  }
}

async function runUpload(client: DeepSeaClient, cmd: Extract<Command, { kind: 'upload' }>, fh: FileHandle): Promise<number> {
  const intr = new Interrupt();
  try {
    const h = client.upload(cmd.remote, readLocal(fh), { overwrite: cmd.overwrite });
    intr.attach(h);
    try {
      await h.result;
      return 0;
    } catch (err) {
      if (intr.fired) return await intr.settle();
      if (err instanceof LocalError) {
        say(err.message);
        return 1;
      }
      throw err;
    }
  } finally {
    intr.dispose();
    await fh.close().catch(() => undefined);
  }
}

// ---------- download ----------

export async function prepareDownload(cmd: Extract<Command, { kind: 'download' }>): Promise<Prepared> {
  let exists = true;
  try {
    await lstat(cmd.local);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      // 例如 ENOTDIR、EACCES：查不了，也写不进去（统一审查第 1 轮 F-cli-5）
      say('cannot write local file');
      return { code: 1 };
    }
    exists = false;
  }
  if (exists && !cmd.overwrite) {
    say('local file exists (use --overwrite)');
    return { code: 1 };
  }
  return { run: (client) => runDownload(client, cmd) };
}

/**
 * 文件系统不支持硬链接时 link 的错误码。EISDIR：Windows 上 FAT、exFAT 建硬链接回 ERROR_INVALID_FUNCTION，libuv 把它
 * 映射成 EISDIR（按 libuv 的映射推断，没在 FAT 上实测；统一审查第 2 轮 F2-client-3、S2-3）。回退前先 lstat 目标，
 * 所以把别的原因的 EISDIR 也当作"不支持"，结果仍不会覆盖已有的目标。
 */
const NO_HARD_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EISDIR']);

/**
 * 把下载好的临时文件放到目标（决策 14）。覆盖时 rename；不覆盖时 link 到目标再删临时文件，目标在下载期间
 * 被建出来时得到 EEXIST，不覆盖；文件系统不支持硬链接时先 lstat 确认目标不存在再 rename。
 * 返回 'ok'（临时文件已经不在了）、'exists'、'failed'（后两种临时文件还在，由调用方删）。
 */
export async function placeDownloaded(tmp: string, target: string, overwrite: boolean): Promise<'ok' | 'exists' | 'failed'> {
  const renameTo = async (): Promise<'ok' | 'failed'> => {
    try {
      await rename(tmp, target);
      return 'ok';
    } catch {
      return 'failed';
    }
  };
  if (overwrite) return renameTo();
  try {
    await link(tmp, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? '';
    if (code === 'EEXIST') return 'exists';
    if (!NO_HARD_LINK.has(code)) return 'failed';
    try {
      await lstat(target);
      return 'exists';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return 'failed';
    }
    return renameTo();
  }
  await rm(tmp, { force: true }).catch(() => undefined);
  return 'ok';
}

async function runDownload(client: DeepSeaClient, cmd: Extract<Command, { kind: 'download' }>): Promise<number> {
  const intr = new Interrupt();
  let tmp: string | undefined;
  let out: Writable | undefined;
  try {
    const h = await client.download(cmd.remote);
    intr.attach(h);
    // 先写到目标所在目录的临时文件，END 到了再放到目标；名字太长时只取开头一段（决策 14）
    const tmpPath = join(dirname(cmd.local), partFileName(basename(cmd.local), randomBytes(4).toString('hex')));
    let fh: FileHandle;
    try {
      fh = await open(tmpPath, 'wx');
    } catch {
      h.cancel();
      say('cannot write local file');
      return 1;
    }
    tmp = tmpPath;
    const ws = fh.createWriteStream();
    out = ws;
    let writeFailed = false;
    const written = pipeline(h.data, ws).catch((err: unknown) => {
      // 远端失败时 data 被提前关闭，那不是本地写的问题
      if ((err as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        writeFailed = true;
        h.cancel();
      }
      throw err;
    });
    written.catch(() => undefined);
    try {
      await h.result;
      await written;
    } catch (err) {
      if (intr.fired) return await intr.settle();
      if (writeFailed) {
        say('cannot write local file');
        return 1;
      }
      throw err;
    }
    const placed = await placeDownloaded(tmpPath, cmd.local, cmd.overwrite);
    if (placed === 'exists') {
      say('local file exists (use --overwrite)');
      return 1;
    }
    if (placed === 'failed') {
      say('cannot write local file');
      return 1;
    }
    tmp = undefined;
    return 0;
  } catch (err) {
    if (intr.fired) return await intr.settle();
    throw err;
  } finally {
    intr.dispose();
    if (tmp !== undefined) {
      // 先等文件关上（Windows 上开着的文件删不掉），再删临时文件
      if (out !== undefined && !out.closed) {
        const o = out;
        await new Promise<void>((r) => {
          o.once('close', () => r());
          o.destroy();
        });
      }
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }
}

// ---------- ls ----------

const TYPE_MARK: Record<FsEntryType, string> = { dir: 'd', file: '-', symlink: 'l', other: '?' };

/** 按码点比较（JS 的 < 按 UTF-16 码元比较，增补平面的字符会排错）。 */
export function compareCodePoints(a: string, b: string): number {
  const ia = a[Symbol.iterator]();
  const ib = b[Symbol.iterator]();
  for (;;) {
    const x = ia.next();
    const y = ib.next();
    if (x.done === true) return y.done === true ? 0 : -1;
    if (y.done === true) return 1;
    const d = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (d !== 0) return d;
  }
}

function isoTime(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '?' : d.toISOString();
}

/** 一行：`<类型> <大小> <修改时间> <名字>`。 */
export function formatEntry(e: FsEntry): string {
  return `${TYPE_MARK[e.type]} ${e.size} ${isoTime(e.mtimeMs)} ${escapeName(e.name)}`;
}

export async function runLs(client: DeepSeaClient, path: string): Promise<number> {
  const r = await client.call('fs.list', { path });
  const entries = [...r.entries].sort((a, b) => compareCodePoints(a.name, b.name));
  for (const e of entries) process.stdout.write(`${formatEntry(e)}\n`);
  if (r.truncated) say('listing truncated');
  if (r.omitted > 0) say(`${r.omitted} entries with non-UTF-8 names omitted`);
  return 0;
}

// ---------- exec ----------

/** exec 和 exec --stream 共用的退出码规则。 */
export function execExitCode(r: { exitCode: number | null; signal: string | null; timedOut: boolean }): number {
  if (r.timedOut) {
    say('command timed out');
    return 1;
  }
  if (r.exitCode === null) {
    say(`command terminated by ${r.signal === null ? 'signal' : cleanLine(r.signal)}`);
    return 1;
  }
  return r.exitCode;
}

/** 原样转写，跟着本地输出的速度读（pipe 有背压）；读完或被关闭时完成。 */
function forward(from: Readable, to: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    from.once('close', () => resolve());
    from.pipe(to, { end: false });
  });
}

/** 返回之后才来的 EPIPE（最后一块输出还在写）由它接住，不以未捕获异常退出（统一审查第 2 轮 F2-client-1）。 */
let lateOutputErrorsIgnored = false;
function ignoreLateOutputErrors(): void {
  if (lateOutputErrorsIgnored) return;
  lateOutputErrorsIgnored = true;
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
}

export async function runExecStream(client: DeepSeaClient, command: string): Promise<number> {
  const intr = new Interrupt();
  let offOutputError = (): void => {};
  try {
    const h = await client.execStream({ command });
    intr.attach(h);
    // 本地的输出被关掉（例如 `| head -1` 之后 EPIPE）：取消流，不再写，以 1 退出，不打印堆栈（统一审查第 1 轮 F-cli-6）。
    // pipe 出错后只解除管道、不结束源头，所以把两路源头销毁，转写才会完成；远端已经结束时 cancel 什么也不做（第 2 轮 F2-client-1）
    let outputBroken = false;
    const onOutputError = (): void => {
      if (outputBroken) return;
      outputBroken = true;
      h.cancel();
      h.stdout.destroy();
      h.stderr.destroy();
    };
    process.stdout.on('error', onOutputError);
    process.stderr.on('error', onOutputError);
    offOutputError = () => {
      process.stdout.off('error', onOutputError);
      process.stderr.off('error', onOutputError);
    };
    const outDone = forward(h.stdout, process.stdout);
    const errDone = forward(h.stderr, process.stderr);
    let r;
    try {
      r = await h.result;
    } catch (err) {
      if (intr.fired) return await intr.settle();
      if (outputBroken) {
        await intr.settle();
        return 1;
      }
      throw err;
    }
    await Promise.all([outDone, errDone]);
    if (outputBroken) return 1;
    return execExitCode(r);
  } catch (err) {
    if (intr.fired) return await intr.settle();
    throw err;
  } finally {
    intr.dispose();
    ignoreLateOutputErrors();
    offOutputError();
  }
}
