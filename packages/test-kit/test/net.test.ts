// 网络测试工具：TCP 代理的断网模拟、出示有问题证书的 TLS 服务器。
import net from 'node:net';
import tls from 'node:tls';
import { afterEach, expect, test } from 'vitest';
import { startBadTlsServer, startTcpProxy } from '../src/index.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function echoServer(): Promise<number> {
  const s = net.createServer((sock) => sock.pipe(sock));
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => s.close(() => r())));
  return (s.address() as net.AddressInfo).port;
}

function readOnce(sock: net.Socket, ms: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    sock.once('data', (d) => {
      clearTimeout(t);
      resolve(d.toString());
    });
  });
}

test('代理正常转发；blackhole 后不转发也不关闭；restore 后新连接照常', async () => {
  const proxy = await startTcpProxy(await echoServer());
  cleanups.push(() => proxy.close());
  const sock = net.connect(proxy.port, '127.0.0.1');
  cleanups.push(async () => void sock.destroy());
  await new Promise((r) => sock.once('connect', r));
  sock.write('a');
  expect(await readOnce(sock, 1000)).toBe('a');
  proxy.blackhole();
  let closed = false;
  sock.on('close', () => (closed = true));
  sock.write('b');
  expect(await readOnce(sock, 300)).toBeUndefined();
  expect(closed).toBe(false);
  proxy.restore();
  const s2 = net.connect(proxy.port, '127.0.0.1');
  cleanups.push(async () => void s2.destroy());
  await new Promise((r) => s2.once('connect', r));
  s2.write('c');
  expect(await readOnce(s2, 1000)).toBe('c');
});

test('dropAll 断开经代理的连接', async () => {
  const proxy = await startTcpProxy(await echoServer());
  cleanups.push(() => proxy.close());
  const sock = net.connect(proxy.port, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  await new Promise((r) => setTimeout(r, 50));
  expect(proxy.connections()).toBe(1);
  const closed = new Promise((r) => sock.once('close', r));
  proxy.dropAll();
  await closed;
});

for (const kind of ['untrusted', 'wrong-host'] as const) {
  test(`${kind}：信任 trustedCa 的客户端握手失败，服务器收不到任何数据`, async () => {
    const bad = await startBadTlsServer(kind);
    cleanups.push(() => bad.close());
    const err = await new Promise<string>((resolve) => {
      const sock = tls.connect({ host: '127.0.0.1', port: bad.port, servername: 'localhost', ca: bad.trustedCa }, () => {
        sock.write('GET / HTTP/1.1\r\nAuthorization: Bearer x\r\n\r\n');
        resolve('connected');
      });
      sock.on('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    });
    expect(err).not.toBe('connected');
    await new Promise((r) => setTimeout(r, 50));
    expect(bad.received()).toBe('');
  });
}
