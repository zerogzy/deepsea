// 文件操作（规格 agent-files，stream-channel 里上传下载的部分；p1b-files-and-streams design.md 决策 6、7、12）。
//
// 路径（决策 7、12）：
// - 格式（非空、不超过 FS_PATH_MAX_BYTES、不含 NUL）由协议层校验，不合格的回 BAD_REQUEST，到不了这里；
// - 绝对路径原样用，相对路径（包括 '.'）相对 homeDir 解析；不展开 '~'；
// - 中转端不限制能访问哪些目录，只受进程用户的系统权限约束。
//
// 错误（决策 7）：文件系统原因的失败一律抛 RpcFailure(FS_FAILED)，data 为 {reason}，reason 按 errno 映射
// （fsReasonOf）；message 固定为 FS_FAILED_MESSAGE，不带路径和 errno 原文。
//
// 普通文件 RPC：fsList、fsStat、fsMkdir、fsRename、fsRemove、fsRealpath，做法见决策 7 的表。
//
// 下载（openDownload，流方向 'out'）：
// - 用 O_RDONLY | O_NONBLOCK 打开（Windows 上没有 O_NONBLOCK，只用 O_RDONLY），fstat：目录回 is_dir，其他非普通
//   文件回 other；结果 {size, mtimeMs} 取自 fstat；
// - 打开完成时 stream.throwIfCancelled()；之后从同一个文件描述符顺序读，每次最多 STREAM_MAX_DATA_BYTES，交给
//   stream.write；读到末尾 stream.end({bytes})；读失败 stream.fail(FS_FAILED)；
// - 收尾（取消、违规、使用端断开、和管理端断开、打开失败）：关闭文件。
//
// 上传（openUpload，流方向 'in'）：
// - lstat 目标：是目录回 is_dir；已存在且不覆盖回 exists；
// - 在目标目录建临时文件 `.<目标名>.deepsea-<8 位随机十六进制>.part`（O_CREAT | O_EXCL | O_WRONLY，0o666；目标名太长时只取开头一段，
//   临时文件名不超过 255 字节）；
//   上一级目录不存在得到 ENOENT，回 not_found；
// - 打开完成时 stream.throwIfCancelled()；收到的 DATA 按顺序写入，写完 stream.consumed(n)；
// - 收到使用端的 END：关闭文件，覆盖时 rename，不覆盖时 link 到目标再删临时文件（目标已存在得到 EEXIST，
//   回 ERROR FS_FAILED exists）；成功后 stream.end({bytes})；
// - 失败、取消、使用端断开、和管理端断开：关闭文件、删除临时文件，目标保持原样。
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { link, lstat, mkdir, open, opendir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { FS_LIST_MAX_ENTRIES, STREAM_MAX_DATA_BYTES, partFileName, rpcError } from '@deepsea/protocol';
import type { FsEntry, FsEntryType, FsFailReason, FsStat, ParamsOf, ResultOf } from '@deepsea/protocol';
import { RpcFailure } from './connection.ts';
import type { StreamHandle } from './streams.ts';

export interface FilesOptions {
  /** 相对路径的基准，也是 fs.realpath('.') 的结果。正式运行时为 os.homedir()，测试时注入临时目录。 */
  homeDir: string;
}

/** FS_FAILED 的 message：固定文字，不带路径和 errno 原文（决策 7）。 */
export const FS_FAILED_MESSAGE = 'file operation failed';

/** 上传临时文件名里的标记：`.<目标名>.deepsea-<8 位十六进制>.part`。 */
export const UPLOAD_TEMP_PATTERN = /\.deepsea-[0-9a-f]{8}\.part$/;

const REASONS: Readonly<Record<string, FsFailReason>> = {
  ENOENT: 'not_found',
  EEXIST: 'exists',
  ENOTDIR: 'not_dir',
  EISDIR: 'is_dir',
  ENOTEMPTY: 'not_empty',
  EACCES: 'permission',
  EPERM: 'permission',
  ENOSPC: 'no_space',
  EDQUOT: 'no_space',
};

/** 按 errno 取 FS_FAILED 的 reason（决策 7 的表）；不认识的、没有 code 的为 'other'。 */
export function fsReasonOf(code: string | undefined): FsFailReason {
  return (code !== undefined && Object.hasOwn(REASONS, code) ? REASONS[code] : undefined) ?? 'other';
}

/** 指定 reason 的 RpcFailure(FS_FAILED)。 */
export function fsFailed(reason: FsFailReason): RpcFailure {
  return new RpcFailure(rpcError('FS_FAILED', FS_FAILED_MESSAGE, { reason }));
}

/** 把文件系统的异常转成 RpcFailure(FS_FAILED)。已经是 RpcFailure 的原样返回。 */
export function fsFailure(err: unknown): RpcFailure {
  if (err instanceof RpcFailure) return err;
  const code = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  return fsFailed(fsReasonOf(code));
}

/** 绝对路径原样返回，相对路径相对 homeDir 解析；不展开 '~'。 */
export function resolveFsPath(p: string, options: FilesOptions): string {
  return path.isAbsolute(p) ? p : path.resolve(options.homeDir, p);
}

/** 把 fs 调用的异常转成 FS_FAILED 再抛。 */
async function fsCall<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (err) {
    throw fsFailure(err);
  }
}

function typeOf(st: Stats): FsEntryType {
  if (st.isFile()) return 'file';
  if (st.isDirectory()) return 'dir';
  if (st.isSymbolicLink()) return 'symlink';
  return 'other';
}

function statOf(st: Stats): FsStat {
  return { type: typeOf(st), size: st.size, mtimeMs: Math.floor(st.mtimeMs), atimeMs: Math.floor(st.atimeMs) };
}

function codeOf(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

/** fs.list 同时进行的 lstat 个数。 */
const FS_LIST_LSTAT_CONCURRENCY = 32;

export async function fsList(params: ParamsOf<'fs.list'>, options: FilesOptions): Promise<ResultOf<'fs.list'>> {
  const dirPath = resolveFsPath(params.path, options);
  // 名字按 Buffer 读（类型定义里没有 'buffer'，运行时支持），再判断是不是合法 UTF-8
  const dir = await fsCall(() => opendir(dirPath, { encoding: 'buffer' as BufferEncoding }));
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const names: string[] = [];
  let omitted = 0;
  let truncated = false;
  try {
    for (;;) {
      const dirent = await fsCall(() => dir.read());
      if (dirent === null) break;
      let name: string;
      try {
        name = decoder.decode(dirent.name as unknown as Buffer);
      } catch {
        omitted++;
        continue;
      }
      if (names.length >= FS_LIST_MAX_ENTRIES) {
        truncated = true;
        break;
      }
      names.push(name);
    }
  } finally {
    await dir.close().catch(() => undefined);
  }
  // lstat 并发做：一个接一个等时，每次都要往返线程池，负载下 10000 个条目要几十秒
  const stats = new Array<Stats | undefined>(names.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < names.length) {
      const i = next++;
      try {
        stats[i] = await lstat(path.join(dirPath, names[i]!));
      } catch (err) {
        // 列出之后被删掉的条目跳过；其他原因（例如目录没有 x 权限）按失败回
        if (codeOf(err) !== 'ENOENT') throw fsFailure(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(FS_LIST_LSTAT_CONCURRENCY, names.length) }, worker));
  const entries: FsEntry[] = [];
  names.forEach((name, i) => {
    const st = stats[i];
    if (st !== undefined) entries.push({ name, ...statOf(st) });
  });
  return { entries, truncated, omitted };
}

export async function fsStat(params: ParamsOf<'fs.stat'>, options: FilesOptions): Promise<ResultOf<'fs.stat'>> {
  const p = resolveFsPath(params.path, options);
  return statOf(await fsCall(() => stat(p)));
}

export async function fsMkdir(params: ParamsOf<'fs.mkdir'>, options: FilesOptions): Promise<ResultOf<'fs.mkdir'>> {
  const p = resolveFsPath(params.path, options);
  await fsCall(() => mkdir(p, { recursive: params.recursive === true }));
  return {};
}

export async function fsRename(params: ParamsOf<'fs.rename'>, options: FilesOptions): Promise<ResultOf<'fs.rename'>> {
  const from = resolveFsPath(params.from, options);
  const to = resolveFsPath(params.to, options);
  if (params.overwrite !== true) {
    // lstat：指向不存在目标的符号链接也算已存在
    let exists = true;
    try {
      await lstat(to);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw fsFailure(err);
      exists = false;
    }
    if (exists) throw fsFailed('exists');
  }
  await fsCall(() => rename(from, to));
  return {};
}

export async function fsRemove(params: ParamsOf<'fs.remove'>, options: FilesOptions): Promise<ResultOf<'fs.remove'>> {
  const p = resolveFsPath(params.path, options);
  const st = await fsCall(() => lstat(p));
  // 都不跟随符号链接：lstat 判断的是条目本身，rm 递归时删的是链接本身
  if (st.isDirectory()) await fsCall(() => (params.recursive === true ? rm(p, { recursive: true }) : rmdir(p)));
  else await fsCall(() => unlink(p));
  return {};
}

export async function fsRealpath(params: ParamsOf<'fs.realpath'>, options: FilesOptions): Promise<ResultOf<'fs.realpath'>> {
  const p = resolveFsPath(params.path, options);
  return { path: await fsCall(() => realpath(p)) };
}

/** Windows 上没有 O_NONBLOCK（决策 6）。 */
const DOWNLOAD_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** 打开一个下载流。stream 是处理函数一开始就登记好的流（方向 'out'）。 */
export async function openDownload(
  params: ParamsOf<'fs.download'>,
  stream: StreamHandle,
  options: FilesOptions,
): Promise<ResultOf<'fs.download'>> {
  const p = resolveFsPath(params.path, options);
  let fh: FileHandle | undefined;
  let closing = false;
  const close = (): void => {
    closing = true;
    const h = fh;
    fh = undefined;
    h?.close().catch(() => undefined);
  };
  // 收尾（取消、违规、断开、打开失败）：关闭文件。打开期间就注册：打开完成前收尾的，打开完成后立即关
  stream.onAbort(close);
  const handle = await fsCall(() => open(p, DOWNLOAD_FLAGS));
  fh = handle;
  if (closing) close();
  // 打开期间被取消或使用端已断开：以 CANCELLED 失败
  stream.throwIfCancelled();
  let st: Stats;
  try {
    st = await fsCall(() => handle.stat());
    if (!st.isFile()) throw fsFailed(st.isDirectory() ? 'is_dir' : 'other');
  } catch (err) {
    close();
    throw err;
  }
  stream.throwIfCancelled();
  void pumpDownload(handle, stream).finally(close);
  return { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
}

/** 从文件描述符的当前位置顺序读到末尾，交给 stream.write；结束发 END，读失败发 ERROR FS_FAILED。 */
async function pumpDownload(fh: FileHandle, stream: StreamHandle): Promise<void> {
  let bytes = 0;
  try {
    for (;;) {
      if (stream.ended) return;
      // 每次新分配：write 返回前帧可能还引用着这块内存
      const buf = Buffer.allocUnsafe(STREAM_MAX_DATA_BYTES);
      const { bytesRead } = await fh.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      if (!(await stream.write(buf.subarray(0, bytesRead)))) return;
      bytes += bytesRead;
    }
    await stream.end({ bytes });
  } catch (err) {
    // 收尾时关掉了文件，读会失败：流已经结束，fail 不再发帧
    await stream.fail(fsFailure(err).error);
  }
}

/** 打开一个上传流。stream 是处理函数一开始就登记好的流（方向 'in'）。 */
export async function openUpload(
  params: ParamsOf<'fs.upload'>,
  stream: StreamHandle,
  options: FilesOptions,
): Promise<ResultOf<'fs.upload'>> {
  const target = resolveFsPath(params.path, options);
  const overwrite = params.overwrite === true;
  let existing: Stats | undefined;
  try {
    existing = await lstat(target);
  } catch (err) {
    if (codeOf(err) !== 'ENOENT') throw fsFailure(err);
  }
  if (existing?.isDirectory() === true) throw fsFailed('is_dir');
  if (existing !== undefined && !overwrite) throw fsFailed('exists');
  // 查目标期间被取消了就不建临时文件
  stream.throwIfCancelled();

  // 名字太长时只取开头一段，临时文件名不超过 255 字节（决策 6）
  const temp = path.join(path.dirname(target), partFileName(path.basename(target), randomBytes(4).toString('hex')));
  let fh: FileHandle | undefined;
  let fhClosed = false;
  let tempCreated = false;
  /** 已经收尾或失败，之后的数据和 END 不再处理。 */
  let finished = false;
  const cleanup = async (): Promise<void> => {
    if (fh !== undefined && !fhClosed) {
      fhClosed = true;
      await fh.close().catch(() => undefined);
    }
    if (tempCreated) {
      tempCreated = false;
      await unlink(temp).catch(() => undefined);
    }
  };
  // 收尾（取消、违规、断开、打开失败）：关闭文件、删除临时文件
  stream.onAbort(() => {
    finished = true;
    void cleanup();
  });
  // 上一级目录不存在得到 ENOENT，回 not_found
  fh = await fsCall(() => open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o666));
  tempCreated = true;
  if (stream.ended) await cleanup();
  stream.throwIfCancelled();
  const file = fh;

  let bytes = 0;
  let chain: Promise<void> = Promise.resolve();
  const run = (task: () => Promise<void>): void => {
    chain = chain.then(async () => {
      if (finished) return;
      try {
        await task();
      } catch (err) {
        finished = true;
        // 先删临时文件再发 ERROR：使用端收到 ERROR 时临时文件已经不在了
        await cleanup();
        await stream.fail(fsFailure(err).error);
      }
    });
  };
  stream.onData((data) =>
    run(async () => {
      let off = 0;
      while (off < data.byteLength) {
        const { bytesWritten } = await file.write(data, off, data.byteLength - off, null);
        off += bytesWritten;
      }
      bytes += data.byteLength;
      stream.consumed(data.byteLength);
    }),
  );
  stream.onEnd(() =>
    run(async () => {
      fhClosed = true;
      await file.close();
      if (overwrite) {
        await rename(temp, target);
        tempCreated = false;
      } else {
        // link 不覆盖：上传期间出现的同名文件得到 EEXIST，回 exists
        await link(temp, target);
        tempCreated = false;
        await unlink(temp).catch(() => undefined);
      }
      finished = true;
      await stream.end({ bytes });
    }),
  );
  return {};
}
