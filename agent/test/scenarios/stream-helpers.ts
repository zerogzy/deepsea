// 流通道和 exec.stream 场景测试共用的小工具（不是测试文件）。只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
//
// 测试拓扑：test-kit 的网关（真实 WSS）+ startTestAgent（真实中转端，exec 用 testShell）+ gw.connectClient 开的使用端连接。
// 使用端发 exec.stream 打开流，收发的流帧都经过网关转发。claude 用不到，startTestAgent 要求的脚本给最小的 single 录制。
import { expect } from 'vitest';
import { STREAM_CREDIT_BATCH_BYTES, parseStreamEndPayload, parseStreamErrorPayload } from '@deepsea/protocol';
import type { ParamsOf, RpcError } from '@deepsea/protocol';
import { loadRecording } from '../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, ReceivedStreamFrame, TestConnection } from '../../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../../../manager/test/scenarios/helpers.ts';

/** startTestAgent 要求的 claude 脚本：本组测试不开会话，给最小的录制即可。 */
export const minimalClaude = () => loadRecording('single');

let rpcSeq = 0;

/** 发 exec.stream 请求，不等结果。返回 RPC id。 */
export function sendExecStream(client: TestConnection, params: ParamsOf<'exec.stream'> | Record<string, unknown>): string {
  const id = `xs${++rpcSeq}`;
  sendRpc(client, id, 'exec.stream', params);
  return id;
}

/** 发 exec.stream 请求并等它的响应帧。 */
export async function callExecStream(
  client: TestConnection,
  params: ParamsOf<'exec.stream'> | Record<string, unknown>,
  timeoutMs = 5000,
): Promise<ReceivedFrame> {
  const id = sendExecStream(client, params);
  return client.next(isResponse(id), timeoutMs);
}

/** 打开一个执行流，断言打开成功（结果是 {}）。 */
export async function openExecStream(client: TestConnection, params: ParamsOf<'exec.stream'>, timeoutMs = 5000): Promise<void> {
  const res = await callExecStream(client, params, timeoutMs);
  expect(res.error, `exec.stream 打开失败：${JSON.stringify(res.error)}`).toBeUndefined();
  expect(res.result).toEqual({});
}

/** 流帧谓词：给定流 ID 的任意帧。 */
export const sid = (streamId: number) => (f: ReceivedStreamFrame) => f.streamId === streamId;

/** 是终止帧（END 或 ERROR）。 */
export const isTerminal = (f: ReceivedStreamFrame): boolean => f.op === 'end' || f.op === 'error';

/** 解析 END 的载荷，断言是 JSON 对象。 */
export function endValue(f: ReceivedStreamFrame): Record<string, unknown> {
  expect(f.op).toBe('end');
  const r = parseStreamEndPayload((f as { payload: Uint8Array }).payload);
  expect(r.ok, 'END 载荷应当是 JSON 对象').toBe(true);
  return (r as { ok: true; value: Record<string, unknown> }).value;
}

/** 解析 ERROR 的载荷，断言形状同 RPC 错误。 */
export function errorValue(f: ReceivedStreamFrame): RpcError {
  expect(f.op).toBe('error');
  const r = parseStreamErrorPayload((f as { payload: Uint8Array }).payload);
  expect(r.ok, 'ERROR 载荷应当是 RPC 错误').toBe(true);
  return (r as { ok: true; error: RpcError }).error;
}

export interface StreamOutcome {
  /** DATA 帧按顺序拼起来。 */
  stdout: Buffer;
  /** DATA_STDERR 帧按顺序拼起来。 */
  stderr: Buffer;
  /** 收到的这个流的全部帧（含终止帧）。 */
  frames: ReceivedStreamFrame[];
  /** 终止帧。 */
  terminal: ReceivedStreamFrame;
}

export interface ReadOptions {
  /** 收到数据就补回额度：攒满 STREAM_CREDIT_BATCH_BYTES 补一次（和 client-core 的做法相同，免得 CREDIT 帧太多触发限速）。 */
  credit?: boolean;
  /** 等下一帧的期限，默认 5000。 */
  frameTimeoutMs?: number;
  /** 每收到一帧调用（含终止帧）。 */
  onFrame?: (f: ReceivedStreamFrame, at: number) => void;
}

/** 读一个流直到终止帧（END 或 ERROR）。 */
export async function readStream(client: TestConnection, streamId: number, options: ReadOptions = {}): Promise<StreamOutcome> {
  const { credit = false, frameTimeoutMs = 5000, onFrame } = options;
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const frames: ReceivedStreamFrame[] = [];
  let uncredited = 0;
  for (;;) {
    const f = await client.nextStream(sid(streamId), frameTimeoutMs);
    frames.push(f);
    onFrame?.(f, Date.now());
    if (f.op === 'data' || f.op === 'data_stderr') {
      (f.op === 'data' ? out : err).push(Buffer.from(f.data));
      if (credit) {
        uncredited += f.data.byteLength;
        if (uncredited >= STREAM_CREDIT_BATCH_BYTES) {
          client.sendStream({ op: 'credit', streamId, credit: uncredited });
          uncredited = 0;
        }
      }
    }
    if (isTerminal(f)) return { stdout: Buffer.concat(out), stderr: Buffer.concat(err), frames, terminal: f };
  }
}

/** 断言终止帧是 END，返回载荷。 */
export function expectEnd(o: StreamOutcome): Record<string, unknown> {
  expect(o.terminal.op, o.terminal.op === 'error' ? `收到 ERROR：${JSON.stringify(errorValue(o.terminal))}` : '').toBe('end');
  return endValue(o.terminal);
}

/** 断言终止帧是 ERROR 且错误码为 code。 */
export function expectError(o: StreamOutcome, code: string): RpcError {
  expect(o.terminal.op).toBe('error');
  const e = errorValue(o.terminal);
  expect(e.code).toBe(code);
  return e;
}

/** 断言 RPC 响应排在这个流的第一个流帧之前（规格 stream-channel「用 RPC 打开流」：结果先于数据）。 */
export function expectResultBeforeFrames(client: TestConnection, rpcId: string, streamId: number): void {
  const resIdx = client.frames.findIndex(isResponse(rpcId));
  const frameIdx = client.frames.findIndex((f) => {
    const d = client.decodeStream(f);
    return d !== undefined && d.streamId === streamId;
  });
  expect(resIdx, '应当收到打开的结果').toBeGreaterThanOrEqual(0);
  if (frameIdx >= 0) expect(resIdx).toBeLessThan(frameIdx);
}

/**
 * 用 bash 内建命令（不启动子进程）向标准输出写 blocks 块、每块 4096 字节的数据：第 i 块是 8 位十进制的 i 加 4088 个 '0'。
 * Windows 上中转端只结束 shell 本身，不启动子进程就不会在宿主机上留下进程。
 */
export function blocksCommand(blocks: number): string {
  return `printf -v pad '%04088d' 0; for ((i=0;i<${blocks};i++)); do printf '%08d%s' $i "$pad"; done`;
}

/** blocksCommand 写出的数据。 */
export function blocksData(blocks: number): Buffer {
  const pad = '0'.repeat(4088);
  const parts: Buffer[] = [];
  for (let i = 0; i < blocks; i++) parts.push(Buffer.from(String(i).padStart(8, '0') + pad, 'latin1'));
  return Buffer.concat(parts);
}

/**
 * 不启动子进程、一直运行（最多 seconds 秒后自己退出）的命令。只用 bash 内建命令空转：Windows 上中转端只结束 shell 本身，
 * 有子进程会留在宿主机上；$SECONDS 保证即使没被结束也会自己退出。
 */
export function busyCommand(seconds = 20, prefix = ''): string {
  return `${prefix}while [ $SECONDS -lt ${seconds} ]; do :; done`;
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
