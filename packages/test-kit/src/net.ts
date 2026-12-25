// 网络相关的测试工具：模拟断网的 TCP 代理、出示有问题证书的 TLS 服务器。端口都由系统分配。
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';

export interface TcpProxy {
  /** 代理监听的端口（127.0.0.1）。 */
  readonly port: number;
  /** 当前经代理建立的连接数。 */
  connections(): number;
  /**
   * 模拟网络中断：两个方向都不再转发数据，但不关闭任何一端的连接，双方都收不到关闭或错误。
   * 期间新来的连接也只接受、不转发。
   */
  blackhole(): void;
  /** 结束中断，之后的新连接照常转发（中断期间吞掉的数据不补发，旧连接通常已被双方判定失效）。 */
  restore(): void;
  /** 立即断开所有经代理的连接（双方都会收到 TCP 关闭）。 */
  dropAll(): void;
  close(): Promise<void>;
}

/** 启动一个转发到 127.0.0.1:targetPort 的 TCP 代理。 */
export async function startTcpProxy(targetPort: number): Promise<TcpProxy> {
  let blackholed = false;
  const pairs = new Set<[net.Socket, net.Socket]>();
  const server = net.createServer((inbound) => {
    const outbound = net.connect(targetPort, '127.0.0.1');
    const pair: [net.Socket, net.Socket] = [inbound, outbound];
    pairs.add(pair);
    const forward = (from: net.Socket, to: net.Socket): void => {
      from.on('data', (d) => {
        if (!blackholed) to.write(d);
      });
      from.on('end', () => {
        if (!blackholed) to.end();
      });
    };
    forward(inbound, outbound);
    forward(outbound, inbound);
    const cleanup = (): void => {
      pairs.delete(pair);
      inbound.destroy();
      outbound.destroy();
    };
    inbound.on('error', cleanup);
    outbound.on('error', cleanup);
    inbound.on('close', () => {
      if (!blackholed) cleanup();
    });
    outbound.on('close', () => {
      if (!blackholed) cleanup();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    connections: () => pairs.size,
    blackhole: () => {
      blackholed = true;
    },
    restore: () => {
      blackholed = false;
    },
    dropAll: () => {
      for (const [a, b] of [...pairs]) {
        a.destroy();
        b.destroy();
      }
      pairs.clear();
    },
    async close() {
      for (const [a, b] of [...pairs]) {
        a.destroy();
        b.destroy();
      }
      pairs.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export interface BadTlsServer {
  readonly port: number;
  /** 测试应当信任的 CA（证书问题是相对这个 CA 说的）。 */
  readonly trustedCa: string;
  /** TLS 握手成功的次数。 */
  handshakes(): number;
  /** 握手成功后收到的原始字节（例如 HTTP 升级请求、Authorization 头）。证书校验正确的客户端应当一个字节都不发。 */
  received(): string;
  close(): Promise<void>;
}

/**
 * 启动一个出示有问题证书的 TLS 服务器：
 * - 'untrusted'：证书由另一个 CA 签发，主机名包含 localhost 和 127.0.0.1；
 * - 'wrong-host'：证书由 trustedCa 签发，但主机名只有 other.invalid。
 * 用来验证客户端在证书校验失败时不发送 token。
 */
export async function startBadTlsServer(kind: 'untrusted' | 'wrong-host'): Promise<BadTlsServer> {
  const trusted = await generateCa({ commonName: 'DeepSea Test Trusted CA' });
  const cert =
    kind === 'untrusted'
      ? await issueServerCert(await generateCa({ commonName: 'DeepSea Test Other CA' }), ['localhost', '127.0.0.1'])
      : await issueServerCert(trusted, ['other.invalid']);
  let handshakes = 0;
  let received = '';
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer({ cert: cert.certPem, key: cert.keyPem }, (sock) => {
    handshakes++;
    sockets.add(sock);
    sock.on('data', (d) => (received += d.toString('latin1')));
    sock.on('error', () => sock.destroy());
    sock.on('close', () => sockets.delete(sock));
  });
  server.on('tlsClientError', (_e, s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    trustedCa: trusted.certPem,
    handshakes: () => handshakes,
    received: () => received,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
