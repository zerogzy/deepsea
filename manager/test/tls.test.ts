// 开发 CA 和服务器证书：生成的证书要能通过 Node 自己的 TLS 校验（tasks 4.1）。
import { createPrivateKey, X509Certificate } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { generateCa, issueServerCert } from '../src/tls.ts';
import type { CertAndKey } from '../src/tls.ts';

let ca: CertAndKey;
let server: CertAndKey;
const HOSTS = ['localhost', '127.0.0.1', 'deepsea-host.mshome.net'];

beforeAll(async () => {
  ca = await generateCa();
  server = await issueServerCert(ca, HOSTS);
});

const servers: tls.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function listen(cert: CertAndKey): Promise<number> {
  const s = tls.createServer({ cert: cert.certPem, key: cert.keyPem }, (sock) => sock.end('ok'));
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

/** 连上并读到 'ok' 返回 'ok'；TLS 校验失败返回错误码。 */
function connect(port: number, options: tls.ConnectionOptions): Promise<string> {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: '127.0.0.1', port, ...options });
    let data = '';
    sock.on('data', (d) => (data += d));
    sock.on('end', () => resolve(data));
    sock.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'ERROR'));
  });
}

describe('证书内容', () => {
  test('CA 是 CA 证书，自签', () => {
    const c = new X509Certificate(ca.certPem);
    expect(c.ca).toBe(true);
    expect(c.verify(c.publicKey)).toBe(true);
    expect(c.publicKey.asymmetricKeyType).toBe('ec');
  });

  test('服务器证书由 CA 签发，不是 CA，SAN 包含全部主机名', () => {
    const c = new X509Certificate(server.certPem);
    const caCert = new X509Certificate(ca.certPem);
    expect(c.ca).toBe(false);
    expect(c.verify(caCert.publicKey)).toBe(true);
    expect(c.checkIssued(caCert)).toBe(true);
    expect(c.checkHost('localhost')).toBe('localhost');
    expect(c.checkHost('deepsea-host.mshome.net')).toBe('deepsea-host.mshome.net');
    expect(c.checkIP('127.0.0.1')).toBe('127.0.0.1');
    expect(c.checkHost('other.example')).toBeUndefined();
    expect(c.subjectAltName).toContain('IP Address:127.0.0.1');
  });

  test('私钥是 PKCS#8 PEM，和证书配对', () => {
    expect(server.keyPem).toMatch(/^-----BEGIN PRIVATE KEY-----\n/);
    expect(new X509Certificate(server.certPem).checkPrivateKey(createPrivateKey(server.keyPem))).toBe(true);
  });

  test('IPv6 地址写成 IP 类型的 SAN', async () => {
    const c = new X509Certificate((await issueServerCert(ca, ['::1'])).certPem);
    expect(c.checkIP('::1')).toBe('::1');
  });

  test('主机名列表为空、含空串或空白时报错', async () => {
    await expect(issueServerCert(ca, [])).rejects.toThrow();
    await expect(issueServerCert(ca, [''])).rejects.toThrow();
    await expect(issueServerCert(ca, ['a b'])).rejects.toThrow();
  });

  test('两次生成的 CA 序列号和密钥都不同', async () => {
    const other = await generateCa();
    expect(new X509Certificate(other.certPem).serialNumber).not.toBe(new X509Certificate(ca.certPem).serialNumber);
    expect(other.keyPem).not.toBe(ca.keyPem);
  });
});

describe('Node 的 TLS 校验', () => {
  test('信任这个 CA 时，按 SAN 里的域名和 IP 都能连上', async () => {
    const port = await listen(server);
    expect(await connect(port, { ca: ca.certPem, servername: 'localhost' })).toBe('ok');
    expect(await connect(port, { ca: ca.certPem, servername: 'deepsea-host.mshome.net' })).toBe('ok');
    // 按 IP 连、不带 servername 时 Node 用 IP 对 SAN 做校验
    expect(await connect(port, { ca: ca.certPem })).toBe('ok');
  });

  test('主机名不在 SAN 里时连接失败', async () => {
    const port = await listen(server);
    expect(await connect(port, { ca: ca.certPem, servername: 'other.example' })).toBe('ERR_TLS_CERT_ALTNAME_INVALID');
  });

  test('不信任这个 CA（用系统默认信任库）时连接失败', async () => {
    const port = await listen(server);
    expect(await connect(port, { servername: 'localhost' })).not.toBe('ok');
  });

  test('信任的是另一个 CA 时连接失败', async () => {
    const port = await listen(server);
    const other = await generateCa();
    expect(await connect(port, { ca: other.certPem, servername: 'localhost' })).not.toBe('ok');
  });

  test('过期的证书连接失败', async () => {
    const expired = await issueServerCert(ca, ['localhost'], { notBefore: new Date('2020-01-01'), validDays: 1 });
    const port = await listen(expired);
    expect(await connect(port, { ca: ca.certPem, servername: 'localhost' })).toBe('CERT_HAS_EXPIRED');
  });
});
