// 开发用 CA 和管理端服务器证书（design.md 决策 12）。
//
// 都用 ECDSA P-256，私钥以 PKCS#8 PEM 输出，证书以 PEM 输出，可以直接交给 Node 的 tls / https。
// 私钥属于凭据（CLAUDE.md「凭据」）：只返回给调用方写进 .dev/ 或测试自己的临时目录，不打日志。
// @peculiar/x509 3.x 依赖 tsyringe，要求先装上 Reflect 元数据的 polyfill（见它的 README），必须在导入 x509 之前
import 'reflect-metadata';
import { webcrypto } from 'node:crypto';
import net from 'node:net';
import * as x509 from '@peculiar/x509';

const crypto = webcrypto as unknown as Crypto;
const ALG: webcrypto.EcKeyGenParams & webcrypto.EcdsaParams = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const DAY_MS = 24 * 60 * 60 * 1000;

/** 一张证书和它的私钥，都是 PEM 文本。 */
export interface CertAndKey {
  certPem: string;
  keyPem: string;
}

export interface CaOptions {
  /** CA 的通用名，默认 "DeepSea Dev CA"。 */
  commonName?: string;
  /** 有效天数，默认 3650。 */
  validDays?: number;
  /** 起始时间，默认当前时间往前一小时（容忍各端时钟略有偏差）。 */
  notBefore?: Date;
}

export interface ServerCertOptions {
  /** 有效天数，默认 825（主流 TLS 客户端接受的上限附近）。 */
  validDays?: number;
  notBefore?: Date;
}

function defaultNotBefore(): Date {
  return new Date(Date.now() - 60 * 60 * 1000);
}

/** 随机 16 字节序列号，首字节清掉最高位，保证按正整数编码。 */
function randomSerial(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[0] = (bytes[0]! & 0x7f) | 0x01;
  return Buffer.from(bytes).toString('hex');
}

function keyToPem(pkcs8: ArrayBuffer): string {
  const b64 = Buffer.from(pkcs8).toString('base64').replace(/.{64}/g, '$&\n');
  return `-----BEGIN PRIVATE KEY-----\n${b64.replace(/\n$/, '')}\n-----END PRIVATE KEY-----\n`;
}

function pemToDer(pem: string, label: string): ArrayBuffer {
  const m = new RegExp(`-----BEGIN ${label}-----([\\s\\S]+?)-----END ${label}-----`).exec(pem);
  if (m === null) throw new Error(`not a ${label} PEM`);
  const der = Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64');
  return der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer;
}

async function generateKeys(): Promise<webcrypto.CryptoKeyPair> {
  return crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
}

async function exportKeyPem(key: CryptoKey): Promise<string> {
  return keyToPem(await crypto.subtle.exportKey('pkcs8', key));
}

/** 生成一个自签 CA。 */
export async function generateCa(options: CaOptions = {}): Promise<CertAndKey> {
  const keys = await generateKeys();
  const notBefore = options.notBefore ?? defaultNotBefore();
  const cert = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: randomSerial(),
      name: [{ CN: [options.commonName ?? 'DeepSea Dev CA'] }],
      notBefore,
      notAfter: new Date(notBefore.getTime() + (options.validDays ?? 3650) * DAY_MS),
      keys,
      signingAlgorithm: ALG,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false, crypto),
      ],
    },
    crypto,
  );
  return { certPem: cert.toString('pem') + '\n', keyPem: await exportKeyPem(keys.privateKey) };
}

/** 主机名列表转成 SAN：IP 地址写成 ip，其余写成 dns。空列表、空串、含空白的主机名报错。 */
function sanEntries(hosts: readonly string[]): x509.JsonGeneralNames {
  if (hosts.length === 0) throw new Error('at least one host is required');
  return hosts.map((h) => {
    if (h.length === 0 || /\s/.test(h)) throw new Error('invalid host name');
    return net.isIP(h) !== 0 ? { type: 'ip' as const, value: h } : { type: 'dns' as const, value: h };
  });
}

/** 用 CA 签发一张管理端服务器证书，SAN 包含给定的全部主机名（IP 或域名）。 */
export async function issueServerCert(
  ca: CertAndKey,
  hosts: readonly string[],
  options: ServerCertOptions = {},
): Promise<CertAndKey> {
  const san = sanEntries(hosts);
  const caCert = new x509.X509Certificate(ca.certPem);
  const caKey = await crypto.subtle.importKey('pkcs8', pemToDer(ca.keyPem, 'PRIVATE KEY'), ALG, false, ['sign']);
  const keys = await generateKeys();
  const notBefore = options.notBefore ?? defaultNotBefore();
  const cert = await x509.X509CertificateGenerator.create(
    {
      serialNumber: randomSerial(),
      subject: [{ CN: [hosts[0]!] }],
      issuer: caCert.subject,
      notBefore,
      notAfter: new Date(notBefore.getTime() + (options.validDays ?? 825) * DAY_MS),
      publicKey: keys.publicKey,
      signingKey: caKey,
      signingAlgorithm: ALG,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension(san, false),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false, crypto),
        await x509.AuthorityKeyIdentifierExtension.create(caCert, false, crypto),
      ],
    },
    crypto,
  );
  return { certPem: cert.toString('pem') + '\n', keyPem: await exportKeyPem(keys.privateKey) };
}
