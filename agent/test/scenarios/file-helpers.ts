// 文件操作（agent-files）和上传下载流（stream-channel）场景测试共用的小工具（不是测试文件）。
// 只依赖接口定义（agent/src/files.ts 导出的常量）、测试脚手架和协议包，不依赖中转端实现。
//
// 测试拓扑：test-kit 的网关（真实 WSS）+ startTestAgent（真实中转端，homeDir 注入本测试的临时目录）
// + gw.connectClient 开的使用端连接。文件 RPC 和流帧都经过网关转发。
//
// 临时目录一律 `deepsea-test-<运行编号>-<标签>-<随机>`，不写 pid 文件（免得多出一个条目影响 fs.list 的断言），
// 测试结束时删除；万一没删掉，本次运行结束时 removeRunTempDirs 按运行编号前缀清掉。
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { STREAM_MAX_DATA_BYTES, STREAM_WINDOW_BYTES, parseFsFailedData } from '@deepsea/protocol';
import type { FsFailReason, Method, ParamsOf, ResultOf, RpcError } from '@deepsea/protocol';
import { canonicalTmpdir, getRunId } from '../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestGatewayOptions } from '../../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../../../manager/test/scenarios/helpers.ts';
// 只取常量（接口定义），不依赖实现。
import { UPLOAD_TEMP_PATTERN } from '../../src/files.ts';
import { Cleanups, call, fails, ok, setup, waitUntil } from './session-helpers.ts';
import type { Env } from './session-helpers.ts';
import { minimalClaude, readStream, sid } from './stream-helpers.ts';
import type { StreamOutcome } from './stream-helpers.ts';

export { UPLOAD_TEMP_PATTERN };

/** 建一个本测试的临时目录，登记到清理列表（测试结束时删除）。 */
export function makeTestDir(cleanups: Cleanups, label: string): string {
  const dir = mkdtempSync(path.join(canonicalTmpdir(), `deepsea-test-${getRunId()}-${label}-`));
  cleanups.add(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

export interface FilesEnv extends Env {
  /** 注入给中转端的家目录（临时目录）。 */
  home: string;
}

/** 建临时家目录，启动网关、注入这个家目录的中转端和一条使用端连接，全部登记到清理列表。 */
export async function setupFiles(cleanups: Cleanups, gwOptions?: TestGatewayOptions): Promise<FilesEnv> {
  const home = makeTestDir(cleanups, 'home');
  const env = await setup(cleanups, { claude: minimalClaude(), homeDir: home }, gwOptions);
  return { ...env, home };
}

/** 发一个文件 RPC，断言成功，返回 result。 */
export async function fsOk<M extends Method>(client: TestConnection, method: M, params: ParamsOf<M>, timeoutMs = 5000): Promise<ResultOf<M>> {
  return (await ok(client, method, params, timeoutMs)) as ResultOf<M>;
}

/** 断言是 FS_FAILED，data 合规且 reason 对上；message 不含 params 里的路径。 */
export function expectFsFailed(error: RpcError | undefined, reason: FsFailReason, paths: string[] = []): void {
  expect(error, '应当返回错误').toBeDefined();
  expect(error!.code).toBe('FS_FAILED');
  const r = parseFsFailedData(error!.data);
  expect(r.ok, `FS_FAILED 的 data 不合规：${JSON.stringify(error!.data)}`).toBe(true);
  expect((r as { ok: true; data: { reason: string } }).data.reason).toBe(reason);
  // 规格 agent-files「文件操作失败时的错误」：message 不含路径。太短的路径（如 'a'）可能碰巧是普通单词的一部分，不查
  for (const p of paths) if (p.length >= 4) expect(error!.message).not.toContain(p);
}

/** 发一个文件 RPC，断言以 FS_FAILED 失败且 reason 对上，message 不含参数里的路径。返回 error。 */
export async function fsFails(client: TestConnection, method: Method, params: Record<string, unknown>, reason: FsFailReason, timeoutMs = 5000): Promise<RpcError> {
  const error = (await fails(client, method, params, 'FS_FAILED', timeoutMs)) as RpcError;
  const paths = ['path', 'from', 'to'].map((k) => params[k]).filter((v): v is string => typeof v === 'string');
  expectFsFailed(error, reason, paths);
  return error;
}

let rpcSeq = 0;

/** 发一个 RPC，不等结果，返回 RPC id。 */
export function sendFsRpc(client: TestConnection, method: Method, params: unknown): string {
  const id = `fs${++rpcSeq}`;
  sendRpc(client, id, method, params);
  return id;
}

/** 打开一个下载流，断言成功，返回 {size, mtimeMs}。 */
export async function openDownload(client: TestConnection, params: ParamsOf<'fs.download'>, timeoutMs = 5000): Promise<ResultOf<'fs.download'>> {
  const res = await call(client, 'fs.download', params, timeoutMs);
  expect(res.error, `fs.download 打开失败：${JSON.stringify(res.error)}`).toBeUndefined();
  return res.result as ResultOf<'fs.download'>;
}

/** 打开一个上传流，断言成功（结果是 {}）。 */
export async function openUpload(client: TestConnection, params: ParamsOf<'fs.upload'>, timeoutMs = 5000): Promise<void> {
  const res = await call(client, 'fs.upload', params, timeoutMs);
  expect(res.error, `fs.upload 打开失败：${JSON.stringify(res.error)}`).toBeUndefined();
  expect(res.result).toEqual({});
}

/**
 * 按额度发上传数据：已发出、中转端还没补回的不超过 STREAM_WINDOW_BYTES，每帧最多 STREAM_MAX_DATA_BYTES；
 * 额度用完就等中转端的 CREDIT。中途收到这个流的终止帧就报错。不发 END。
 */
export async function sendUploadData(client: TestConnection, streamId: number, data: Uint8Array, frameTimeoutMs = 10_000): Promise<void> {
  let sent = 0;
  let credited = 0;
  while (sent < data.byteLength) {
    const room = STREAM_WINDOW_BYTES - (sent - credited);
    if (room > 0) {
      const n = Math.min(STREAM_MAX_DATA_BYTES, room, data.byteLength - sent);
      client.sendStream({ op: 'data', streamId, data: data.subarray(sent, sent + n) });
      sent += n;
      continue;
    }
    const f = await client.nextStream(sid(streamId), frameTimeoutMs);
    if (f.op === 'credit') credited += f.credit;
    else throw new Error(`upload stream ${streamId}: expected CREDIT, got ${f.op} after sending ${sent} bytes`);
  }
}

/** 使用端发 END（载荷为空），读到中转端的终止帧为止（中间的 CREDIT 跳过）。 */
export async function finishUpload(client: TestConnection, streamId: number, frameTimeoutMs = 10_000): Promise<StreamOutcome> {
  client.sendStream({ op: 'end', streamId, payload: new Uint8Array(0) });
  return readStream(client, streamId, { frameTimeoutMs });
}

/** 目录里的上传临时文件（名字匹配 UPLOAD_TEMP_PATTERN，或含 `.deepsea-`）。 */
export function tempLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((n) => UPLOAD_TEMP_PATTERN.test(n) || n.includes('.deepsea-'));
}

/** 等目录里出现一个上传临时文件（确认上传已经在写临时文件）。 */
export async function waitTempFile(dir: string, timeoutMs = 5000): Promise<string> {
  await waitUntil(() => tempLeftovers(dir).length > 0, timeoutMs, 'upload temp file appears');
  const names = tempLeftovers(dir);
  expect(names).toHaveLength(1);
  return names[0]!;
}

/**
 * 等目录里的上传临时文件都被删除。规格只说"失败、取消或断开时删除临时文件"，没规定删除和终止帧谁先谁后，
 * 所以失败、取消、断开的场景在这里轮询一个短期限；成功的场景（END 之后）直接断言。
 */
export async function waitNoTempFiles(dir: string, timeoutMs = 2000): Promise<void> {
  await waitUntil(() => tempLeftovers(dir).length === 0, timeoutMs, 'upload temp files removed');
}

export { isResponse };
