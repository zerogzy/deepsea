// PROXY protocol v2 的解析和使用端入口的前置层（p3b-vm-access design.md 决策 7「使用端入口」；规格 public-entry
// 「启用后使用端入口只接受经 frp 进来的连接」「来源地址取自 PROXY 头」）。
//
// 前置层是一个 net.Server：收下 TCP 连接，按模式处理后用 onConnection 交出去（网关里是 httpsServer.emit('connection', socket)）。
// - direct（没启用公网入口）：不读任何东西，直接交出去；监听地址照设置。不解析头，所以不能靠伪造头改来源地址；
// - proxy（启用公网入口）：只监听 127.0.0.1；每条连接先读 PROXY v2 头，PROXY_HEADER_TIMEOUT_MS 内读不满、头不合规都
//   destroy（日志 proxy_header_rejected，带原因，不带内容），合规就把来源地址记下、头后面的字节 unshift 回去再交出去。
// clientAddress(socket) 取来源地址：proxy 模式下是头里的地址，否则是 socket.remoteAddress。
import net from 'node:net';
import type { Socket } from 'node:net';
import type { Logger } from '../log.ts';

/** PROXY v2 的 12 字节签名。 */
export const PROXY_V2_SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
/** 固定部分：签名 12 + 版本命令 1 + 地址族 1 + 长度 2。 */
export const PROXY_V2_FIXED_LENGTH = 16;
/** 地址段长度的上限（字节）。 */
export const PROXY_V2_MAX_ADDRESS_LENGTH = 536;
/** 读头的期限。 */
export const PROXY_HEADER_TIMEOUT_MS = 3_000;

export type ProxyRejectReason = 'bad_signature' | 'bad_version_command' | 'bad_family' | 'too_long';

export type ProxyParseResult =
  /** 还不够判断，要更多字节。 */
  | { kind: 'need_more' }
  /** 合规：头一共 headerLength 字节，来源地址和端口。 */
  | { kind: 'ok'; headerLength: number; source: { address: string; port: number } }
  | { kind: 'reject'; reason: ProxyRejectReason };

/**
 * 解析 buf 开头的 PROXY v2 头（纯函数）。签名逐字节比对，不完整但已有的字节对不上就立即拒绝（例如 v1 的文本头）。
 * 只接受版本命令 0x21（v2、PROXY）和地址族 0x11（TCP/IPv4）、0x21（TCP/IPv6）；地址段长度超过 PROXY_V2_MAX_ADDRESS_LENGTH、
 * 或比这个地址族要的短，都拒绝。
 */
export function parseProxyV2(buf: Buffer): ProxyParseResult {
  // 签名：已有的字节逐个比，对不上立即拒绝（不等凑满 12 字节）
  const sigLen = Math.min(buf.length, PROXY_V2_SIGNATURE.length);
  if (!buf.subarray(0, sigLen).equals(PROXY_V2_SIGNATURE.subarray(0, sigLen))) return { kind: 'reject', reason: 'bad_signature' };
  if (buf.length < 13) return { kind: 'need_more' };
  if (buf[12] !== 0x21) return { kind: 'reject', reason: 'bad_version_command' };
  if (buf.length < 14) return { kind: 'need_more' };
  const family = buf[13];
  const need = family === 0x11 ? IPV4_ADDRESS_LENGTH : family === 0x21 ? IPV6_ADDRESS_LENGTH : undefined;
  if (need === undefined) return { kind: 'reject', reason: 'bad_family' };
  if (buf.length < PROXY_V2_FIXED_LENGTH) return { kind: 'need_more' };
  const len = buf.readUInt16BE(14);
  if (len > PROXY_V2_MAX_ADDRESS_LENGTH) return { kind: 'reject', reason: 'too_long' };
  // 地址段比这个地址族要的短：按地址族不合规处理
  if (len < need) return { kind: 'reject', reason: 'bad_family' };
  if (buf.length < PROXY_V2_FIXED_LENGTH + len) return { kind: 'need_more' };
  const a = buf.subarray(PROXY_V2_FIXED_LENGTH, PROXY_V2_FIXED_LENGTH + need);
  let address: string;
  let port: number;
  if (family === 0x11) {
    address = `${a[0]}.${a[1]}.${a[2]}.${a[3]}`;
    port = a.readUInt16BE(8);
  } else {
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(a.readUInt16BE(i).toString(16));
    // 交给 URL 规范化成压缩形式（::1、2001:db8::5），和 Node 的 remoteAddress 一样的写法
    address = new URL(`http://[${groups.join(':')}]/`).hostname.slice(1, -1);
    port = a.readUInt16BE(32);
  }
  return { kind: 'ok', headerLength: PROXY_V2_FIXED_LENGTH + len, source: { address, port } };
}

/** 地址段里源地址、目的地址、源端口、目的端口的总长度。 */
const IPV4_ADDRESS_LENGTH = 12;
const IPV6_ADDRESS_LENGTH = 36;

export type FrontMode = 'direct' | 'proxy';

export interface FrontServerOptions {
  mode: FrontMode;
  /** 处理完的连接交给它（网关里是 httpsServer.emit('connection', socket)）。 */
  onConnection: (socket: Socket) => void;
  logger: Logger;
  /** 日志里的入口名。 */
  name?: string;
  /** 读头的期限，默认 PROXY_HEADER_TIMEOUT_MS。 */
  headerTimeoutMs?: number;
}

export interface FrontServer {
  readonly mode: FrontMode;
  /** 实际监听的地址；还没监听时为 undefined。 */
  readonly address: { host: string; port: number } | undefined;
  /** 开始监听：proxy 模式下不管 host 是什么都监听 127.0.0.1。 */
  listen(host: string, port: number): Promise<{ host: string; port: number }>;
  /**
   * 换模式：关掉监听和它上面的全部连接（含已经交出去的），按新模式重新监听 host:port（port 为 0 时沿用现在的端口）。
   */
  setMode(mode: FrontMode, host: string, port: number): Promise<{ host: string; port: number }>;
  /** 关掉监听和它上面的全部连接。 */
  close(): Promise<void>;
}

export function createFrontServer(options: FrontServerOptions): FrontServer {
  const { logger } = options;
  const name = options.name ?? 'front';
  const timeoutMs = options.headerTimeoutMs ?? PROXY_HEADER_TIMEOUT_MS;
  let mode = options.mode;
  let server: net.Server | undefined;
  let address: { host: string; port: number } | undefined;
  /** 这个前置层上的全部连接（含已经交出去的），换模式和关闭时一起断开。 */
  const conns = new Set<Socket>();

  const readHeader = (socket: Socket): void => {
    let buf: Buffer = Buffer.alloc(0);
    let done = false;
    const finish = (): void => {
      done = true;
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('close', onClose);
    };
    const reject = (reason: ProxyRejectReason | 'timeout'): void => {
      if (done) return;
      finish();
      logger.warn('proxy_header_rejected', { entry: name, reason });
      socket.destroy();
    };
    const onClose = (): void => finish();
    const onReadable = (): void => {
      let chunk: Buffer | null;
      while (!done && (chunk = socket.read() as Buffer | null) !== null) {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        const r = parseProxyV2(buf);
        if (r.kind === 'need_more') continue;
        if (r.kind === 'reject') {
          reject(r.reason);
          return;
        }
        finish();
        sources.set(socket, r.source.address);
        const rest = buf.subarray(r.headerLength);
        if (rest.length > 0) socket.unshift(rest);
        options.onConnection(socket);
        return;
      }
    };
    const timer = setTimeout(() => reject('timeout'), timeoutMs);
    socket.on('readable', onReadable);
    socket.on('close', onClose);
  };

  const listen = async (host: string, port: number): Promise<{ host: string; port: number }> => {
    const m = mode;
    const s = net.createServer((socket) => {
      conns.add(socket);
      socket.once('close', () => conns.delete(socket));
      // 交出去之前和之后的连接错误都只断开这一条（交出去以后 TLS 那层也会处理）
      socket.on('error', () => socket.destroy());
      if (m === 'direct') options.onConnection(socket);
      else readHeader(socket);
    });
    // proxy 模式只监听本机：PROXY 头只该来自本机的 frpc
    const h = m === 'proxy' ? '127.0.0.1' : host;
    await new Promise<void>((resolve, reject) => {
      s.once('error', reject);
      s.listen(port, h, () => {
        s.off('error', reject);
        resolve();
      });
    });
    const a = s.address() as net.AddressInfo;
    server = s;
    address = { host: a.address, port: a.port };
    return address;
  };

  const shut = async (): Promise<void> => {
    const s = server;
    server = undefined;
    address = undefined;
    for (const c of conns) c.destroy();
    conns.clear();
    if (s !== undefined) await new Promise<void>((resolve) => s.close(() => resolve()));
  };

  return {
    get mode() {
      return mode;
    },
    get address() {
      return address;
    },
    listen,
    async setMode(next, host, port) {
      const keep = port === 0 ? (address?.port ?? 0) : port;
      await shut();
      mode = next;
      return listen(host, keep);
    },
    close: shut,
  };
}

/** 经 proxy 模式的前置层进来的连接 → PROXY 头里的来源地址。 */
const sources = new WeakMap<Socket, string>();

/**
 * 连接的来源地址：proxy 模式下经前置层进来的连接是 PROXY 头里的地址，否则是 socket.remoteAddress。
 * 给 TLS 之上的 socket（req.socket）也能用。
 */
export function clientAddress(socket: Socket): string | undefined {
  const own = sources.get(socket);
  if (own !== undefined) return own;
  // 服务器端的 TLSSocket 把底下的 TCP 连接记在 _parent 上（Node 内部字段，场景测试守着它）
  const parent = (socket as Socket & { _parent?: unknown })._parent;
  if (parent instanceof net.Socket) {
    const p = sources.get(parent);
    if (p !== undefined) return p;
  }
  return socket.remoteAddress;
}
