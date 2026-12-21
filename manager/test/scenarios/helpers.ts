// 管理端网关场景测试共用的小工具（不是测试文件）。只依赖测试脚手架和协议包，不依赖网关实现。
import type { Method } from '@moor/protocol';
import type { ReceivedFrame, TestConnection } from '../../../packages/test-kit/src/index.ts';

/** 使用端发一个 RPC 请求。 */
export function sendRpc(conn: TestConnection, id: string, method: Method | string, params?: unknown): void {
  conn.send(params === undefined ? { ch: 'rpc', id, method } : { ch: 'rpc', id, method, params });
}

/** 是请求形状的帧（管理端转给中转端的）。 */
export const isRequest = (f: ReceivedFrame): boolean =>
  typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc' && typeof f.method === 'string';

/** 是 RPC 响应。给了 id 时只认这个 id。 */
export const isResponse =
  (id?: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' &&
    f !== null &&
    !Buffer.isBuffer(f) &&
    f.ch === 'rpc' &&
    f.method === undefined &&
    (id === undefined || f.id === id);

/** 任何 RPC 帧（请求或响应）。 */
export const isRpc = (f: ReceivedFrame): boolean => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'rpc';

/** 会话事件。给了 sid 时只认这个会话。 */
export const isEvent =
  (sid?: string) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && (sid === undefined || f.sid === sid);

/** agent_status 通知。 */
export const isStatus =
  (online?: boolean) =>
  (f: ReceivedFrame): boolean =>
    typeof f === 'object' &&
    f !== null &&
    !Buffer.isBuffer(f) &&
    f.ch === 'ctl' &&
    f.type === 'agent_status' &&
    (online === undefined || f.online === online);

/** exec 的合法结果。 */
export function execResult(stdout = ''): Record<string, unknown> {
  return { exitCode: 0, signal: null, stdout, stderr: '', timedOut: false, truncated: false };
}

/** 按方法给出合法的结果。 */
export function resultFor(method: string): unknown {
  switch (method) {
    case 'session.open':
      return { sid: 'sess-auto' };
    case 'session.list':
      return { sessions: [] };
    case 'exec':
      return execResult('auto');
    default:
      return {};
  }
}

/**
 * 让模拟中转端自动回复收到的每个请求（合法结果）。返回收到的请求列表（按到达顺序）。
 * 直接挂在底层 ws 上，不消耗 next() 的队列。
 */
export function autoReply(agent: TestConnection): ReceivedFrame[] {
  const seen: ReceivedFrame[] = [];
  agent.ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let f: ReceivedFrame;
    try {
      f = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8'));
    } catch {
      return;
    }
    if (!isRequest(f)) return;
    seen.push(f);
    agent.send({ ch: 'rpc', id: f.id, result: resultFor(f.method) });
  });
  return seen;
}

/**
 * 使用端订阅一个会话，模拟中转端回成功结果，等使用端收到响应。返回中转端看到的该使用端连接的 cid。
 */
export async function subscribe(client: TestConnection, agent: TestConnection, sid: string, id = `sub-${sid}`): Promise<string> {
  sendRpc(client, id, 'session.subscribe', { sid, afterSeq: 0 });
  const req = await agent.next((f) => isRequest(f) && f.method === 'session.subscribe' && f.params?.sid === sid);
  agent.send({ ch: 'rpc', id: req.id, result: {} });
  const res = await client.next(isResponse(id));
  if (res.error !== undefined) throw new Error(`subscribe failed: ${JSON.stringify(res.error)}`);
  return req.cid as string;
}

/**
 * 等 conn.frames 里下标 mark 之后出现满足条件的帧（不经过 next 的队列，用来区分"之后才到的"帧）。
 */
export async function waitFrameAfter(
  conn: TestConnection,
  mark: number,
  predicate: (f: ReceivedFrame) => boolean,
  timeoutMs = 5000,
): Promise<ReceivedFrame> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = conn.frames.slice(mark).find(predicate);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`no matching frame after index ${mark} within ${timeoutMs} ms`);
    await sleep(10);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 等一个 Promise，超时报错。 */
export async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 构造一条大小正好为 bytes 字节（UTF-8）的合法 exec 请求文本，stdin 用 ASCII 填充。 */
export function execRequestOfSize(id: string, command: string, bytes: number): string {
  const head = `{"ch":"rpc","id":"${id}","method":"exec","params":{"command":"${command}","stdin":"`;
  const tail = `"}}`;
  const pad = bytes - Buffer.byteLength(head) - Buffer.byteLength(tail);
  if (pad < 0) throw new Error('requested size too small');
  const text = head + 'a'.repeat(pad) + tail;
  if (Buffer.byteLength(text) !== bytes) throw new Error('size mismatch');
  return text;
}
