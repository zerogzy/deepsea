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
// - 在目标目录建临时文件 `.<目标名>.moor-<8 位随机十六进制>.part`（O_CREAT | O_EXCL | O_WRONLY，0o666）；
//   上一级目录不存在得到 ENOENT，回 not_found；
// - 打开完成时 stream.throwIfCancelled()；收到的 DATA 按顺序写入，写完 stream.consumed(n)；
// - 收到使用端的 END：关闭文件，覆盖时 rename，不覆盖时 link 到目标再删临时文件（目标已存在得到 EEXIST，
//   回 ERROR FS_FAILED exists）；成功后 stream.end({bytes})；
// - 失败、取消、使用端断开、和管理端断开：关闭文件、删除临时文件，目标保持原样。
import type { FsFailReason, ParamsOf, ResultOf } from '@moor/protocol';
import { RpcFailure } from './connection.ts';
import type { StreamHandle } from './streams.ts';

export interface FilesOptions {
  /** 相对路径的基准，也是 fs.realpath('.') 的结果。正式运行时为 os.homedir()，测试时注入临时目录。 */
  homeDir: string;
}

/** FS_FAILED 的 message：固定文字，不带路径和 errno 原文（决策 7）。 */
export const FS_FAILED_MESSAGE = 'file operation failed';

/** 上传临时文件名里的标记：`.<目标名>.moor-<8 位十六进制>.part`。 */
export const UPLOAD_TEMP_PATTERN = /\.moor-[0-9a-f]{8}\.part$/;

/** 按 errno 取 FS_FAILED 的 reason（决策 7 的表）；不认识的、没有 code 的为 'other'。 */
export function fsReasonOf(code: string | undefined): FsFailReason {
  void code;
  throw new Error('not implemented');
}

/** 把文件系统的异常转成 RpcFailure(FS_FAILED)。已经是 RpcFailure 的原样返回。 */
export function fsFailure(err: unknown): RpcFailure {
  void err;
  throw new Error('not implemented');
}

/** 指定 reason 的 RpcFailure(FS_FAILED)。 */
export function fsFailed(reason: FsFailReason): RpcFailure {
  void reason;
  throw new Error('not implemented');
}

/** 绝对路径原样返回，相对路径相对 homeDir 解析；不展开 '~'。 */
export function resolveFsPath(p: string, options: FilesOptions): string {
  void p;
  void options;
  throw new Error('not implemented');
}

export async function fsList(params: ParamsOf<'fs.list'>, options: FilesOptions): Promise<ResultOf<'fs.list'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

export async function fsStat(params: ParamsOf<'fs.stat'>, options: FilesOptions): Promise<ResultOf<'fs.stat'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

export async function fsMkdir(params: ParamsOf<'fs.mkdir'>, options: FilesOptions): Promise<ResultOf<'fs.mkdir'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

export async function fsRename(params: ParamsOf<'fs.rename'>, options: FilesOptions): Promise<ResultOf<'fs.rename'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

export async function fsRemove(params: ParamsOf<'fs.remove'>, options: FilesOptions): Promise<ResultOf<'fs.remove'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

export async function fsRealpath(params: ParamsOf<'fs.realpath'>, options: FilesOptions): Promise<ResultOf<'fs.realpath'>> {
  void params;
  void options;
  throw new Error('not implemented');
}

/** 打开一个下载流。stream 是处理函数一开始就登记好的流（方向 'out'）。 */
export async function openDownload(
  params: ParamsOf<'fs.download'>,
  stream: StreamHandle,
  options: FilesOptions,
): Promise<ResultOf<'fs.download'>> {
  void params;
  void stream;
  void options;
  throw new Error('not implemented');
}

/** 打开一个上传流。stream 是处理函数一开始就登记好的流（方向 'in'）。 */
export async function openUpload(
  params: ParamsOf<'fs.upload'>,
  stream: StreamHandle,
  options: FilesOptions,
): Promise<ResultOf<'fs.upload'>> {
  void params;
  void stream;
  void options;
  throw new Error('not implemented');
}
