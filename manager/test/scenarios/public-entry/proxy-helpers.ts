// public-entry 场景测试共用的小工具（不是测试文件）：手写 PROXY protocol v2 头，以及在头后面接 TLS 的连接。
// 只依赖 Node 和 proxy-protocol.ts 导出的常量，不依赖实现。
//
// PROXY v2 头的形状（haproxy proxy-protocol.txt 2.2；design.md 决策 7「使用端入口」）：
//   12 字节签名 | 版本命令 1 字节（0x21 = v2、PROXY）| 地址族 1 字节（0x11 TCP/IPv4、0x21 TCP/IPv6）|
//   地址段长度 2 字节（大端）| 地址段：IPv4 是 源4 目的4 源端口2 目的端口2（12 字节），IPv6 是 源16 目的16 源端口2 目的端口2（36 字节）；
//   地址段长度比地址族要的长时，多出来的是 TLV，也算在头里。
import { Duplex } from 'node:stream';
import net from 'node:net';
import type { Socket } from 'node:net';
import tls from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { PROXY_V2_SIGNATURE } from '../../../src/frp/proxy-protocol.ts';

/** 签名写成字面量，和实现导出的常量互相核对（免得两边一起写错）。 */
export const SIGNATURE = Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a]);
export const VC_V2_PROXY = 0x21;
export const FAMILY_TCP4 = 0x11;
export const FAMILY_TCP6 = 0x21;

export function ipv4Bytes(a: string): Buffer {
  const parts = a.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) throw new Error(`bad ipv4 ${a}`);
  return Buffer.from(parts);
}

export function ipv6Bytes(a: string): Buffer {
  let groups: string[];
  if (a.includes('::')) {
    const [head, tail] = a.split('::') as [string, string];
    const h = head === '' ? [] : head.split(':');
    const t = tail === '' ? [] : tail.split(':');
    groups = [...h, ...new Array<string>(8 - h.length - t.length).fill('0'), ...t];
  } else {
    groups = a.split(':');
  }
  if (groups.length !== 8) throw new Error(`bad ipv6 ${a}`);
  const buf = Buffer.alloc(16);
  groups.forEach((g, i) => buf.writeUInt16BE(Number.parseInt(g, 16), i * 2));
  return buf;
}

/** IPv6 地址的规范写法（WHATWG URL 的压缩小写形式），比较时两边都过一遍。 */
export function normalizeIpv6(a: string): string {
  return new URL(`http://[${a}]/`).hostname.slice(1, -1);
}

export interface HeaderOptions {
  family: 'ipv4' | 'ipv6';
  src: string;
  srcPort: number;
  dst: string;
  dstPort: number;
  /** 第 13 字节，默认 0x21。 */
  versionCommand?: number;
  /** 第 14 字节，默认按 family。 */
  familyByte?: number;
  /** 地址段后面的 TLV 字节（算进地址段长度）。 */
  tlv?: Buffer;
  /** 直接写进第 15、16 字节的长度（不按实际地址段算）。 */
  lengthOverride?: number;
}

/** 拼一个 PROXY v2 头（只拼，不校验；不合规的头也用它拼）。 */
export function proxyV2Header(o: HeaderOptions): Buffer {
  const addr =
    o.family === 'ipv4'
      ? Buffer.concat([ipv4Bytes(o.src), ipv4Bytes(o.dst), port16(o.srcPort), port16(o.dstPort)])
      : Buffer.concat([ipv6Bytes(o.src), ipv6Bytes(o.dst), port16(o.srcPort), port16(o.dstPort)]);
  const body = o.tlv === undefined ? addr : Buffer.concat([addr, o.tlv]);
  const fixed = Buffer.alloc(4);
  fixed[0] = o.versionCommand ?? VC_V2_PROXY;
  fixed[1] = o.familyByte ?? (o.family === 'ipv4' ? FAMILY_TCP4 : FAMILY_TCP6);
  fixed.writeUInt16BE(o.lengthOverride ?? body.length, 2);
  return Buffer.concat([SIGNATURE, fixed, body]);
}

function port16(p: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(p, 0);
  return b;
}

/** 一个合规的 IPv4 头：来源 src:51234，目的 127.0.0.1:443。 */
export function goodIpv4Header(src = '203.0.113.9', srcPort = 51234): Buffer {
  return proxyV2Header({ family: 'ipv4', src, srcPort, dst: '127.0.0.1', dstPort: 443 });
}

/** 签名对不上导出常量时让测试失败（前提检查）。 */
export function assertSignatureConstant(): void {
  if (!PROXY_V2_SIGNATURE.equals(SIGNATURE)) throw new Error('PROXY_V2_SIGNATURE 和 haproxy 规范的签名不一致');
}

export interface TlsAttempt {
  /** TLS 握手成功（secureConnect）。 */
  secure: boolean;
  /** 底层 TCP 连接在等待期内被关掉了。 */
  closed: boolean;
  /** 从 TCP 连上到底层连接关掉经过的毫秒数；没关掉时 undefined。 */
  closedAfterMs: number | undefined;
  /** 底层 TCP 连接上从管理端收到的字节数（握手了就有 ServerHello）。 */
  serverBytes: number;
  /** 握手成功时可以接着用的 TLS 连接（测试自己收尾）。 */
  tls: TLSSocket;
  raw: Socket;
}

/**
 * 连 127.0.0.1:port，在 TLS 的第一次写（ClientHello）前面拼上 prefix，合成一次 write 发出去（prefix 为 null 时不拼，
 * 线上和直接 tls.connect 一样）；之后的字节原样转发。按 servername localhost、只信任 ca 校验证书。
 * 握手成功、底层连接被关、或 waitMs 到了，三者先到的那个时刻返回。
 */
export async function attemptTls(port: number, ca: string, prefix: Buffer | null, waitMs: number, track: Set<Socket>): Promise<TlsAttempt> {
  const raw = net.connect({ host: '127.0.0.1', port });
  track.add(raw);
  raw.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    raw.once('connect', () => resolve());
    raw.once('error', reject);
  });
  raw.setNoDelay(true);
  const connectedAt = Date.now();
  let serverBytes = 0;
  let closedAt: number | undefined;
  let first = true;
  const duplex = new Duplex({
    write(chunk: Buffer, _enc, cb) {
      const data = first && prefix !== null ? Buffer.concat([prefix, chunk]) : chunk;
      first = false;
      if (raw.destroyed) {
        cb();
        return;
      }
      raw.write(data, () => cb());
    },
    read() {},
    final(cb) {
      raw.end();
      cb();
    },
    destroy(err, cb) {
      raw.destroy();
      cb(err);
    },
  });
  raw.on('data', (c: Buffer) => {
    serverBytes += c.length;
    duplex.push(c);
  });
  raw.on('end', () => duplex.push(null));
  const tlsSock = tls.connect({ socket: duplex, ca, servername: 'localhost' });
  track.add(tlsSock);
  tlsSock.on('error', () => undefined);
  const secure = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), waitMs);
    tlsSock.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(true);
    });
    raw.once('close', () => {
      closedAt = Date.now();
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (raw.destroyed && closedAt === undefined) closedAt = Date.now();
  return {
    secure,
    closed: closedAt !== undefined,
    closedAfterMs: closedAt === undefined ? undefined : closedAt - connectedAt,
    serverBytes,
    tls: tlsSock,
    raw,
  };
}

/** 在一条已经握手的 TLS 连接上发一个 JSON 请求（Connection: close），返回状态码和解析后的 JSON。 */
export function jsonOverTls(sock: TLSSocket, method: string, urlPath: string, body: unknown, deadlineMs: number): Promise<{ status: number; json: any }> {
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const head =
    `${method} ${urlPath} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => fail(new Error(`${method} ${urlPath} 在 ${deadlineMs} 毫秒内没有收完响应`)), deadlineMs);
    let settled = false;
    /** 收完了就解析：有 Content-Length 时收够就算完，否则等连接结束（atEnd）。 */
    const tryFinish = (atEnd: boolean): void => {
      if (settled) return;
      const all = Buffer.concat(chunks);
      const sep = all.indexOf('\r\n\r\n');
      if (sep < 0) {
        if (atEnd) fail(new Error(`响应不完整：${all.toString('utf8').slice(0, 200)}`));
        return;
      }
      const headers = all.subarray(0, sep).toString('latin1').toLowerCase();
      const m = /^http\/1\.1 (\d{3})/.exec(headers);
      if (m === null) {
        fail(new Error(`响应不是 HTTP/1.1：${headers.slice(0, 200)}`));
        return;
      }
      const cl = /\r\ncontent-length: *(\d+)/.exec(headers);
      let bodyBuf = all.subarray(sep + 4);
      if (cl !== null) {
        if (bodyBuf.length < Number(cl[1])) {
          if (atEnd) fail(new Error('响应体不完整'));
          return;
        }
        bodyBuf = bodyBuf.subarray(0, Number(cl[1]));
      } else if (!atEnd) {
        return;
      }
      let rawBody = bodyBuf.toString('utf8');
      if (headers.includes('transfer-encoding: chunked')) rawBody = dechunk(rawBody);
      let json: unknown;
      try {
        json = rawBody === '' ? undefined : JSON.parse(rawBody);
      } catch {
        json = undefined;
      }
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve({ status: Number(m[1]), json });
    };
    const fail = (e: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(e);
    };
    sock.on('data', (c: Buffer) => {
      chunks.push(c);
      tryFinish(false);
    });
    sock.once('error', (e) => fail(e));
    sock.once('end', () => tryFinish(true));
    sock.once('close', () => tryFinish(true));
    sock.write(Buffer.concat([Buffer.from(head, 'latin1'), payload]));
  });
}

function dechunk(s: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const nl = s.indexOf('\r\n', i);
    if (nl < 0) return out;
    const size = Number.parseInt(s.slice(i, nl), 16);
    if (!Number.isFinite(size) || size === 0) return out;
    out += s.slice(nl + 2, nl + 2 + size);
    i = nl + 2 + size + 2;
  }
}
