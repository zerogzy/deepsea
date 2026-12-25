// 安装包里的连接文件：写方（p3b-vm-access design.md 决策 11；规格 client-package「连接文件的格式」「安装包里没有凭据」）。
//
// 格式：{"v":1,"url":"wss://<主机>:<端口>/client","caPem":"-----BEGIN CERTIFICATE-----…"}，只有这三个键。
// url 以 wss:// 开头、路径正好是 /client；caPem 只有 CERTIFICATE 块（一个或多个）。
// 读方的校验在 client/src/main/bundled-connection.ts（两个包分开，不互相 import）；这里只保证写出的文件合规：
// caPem 只取 CA 文件里的 CERTIFICATE 块，别的内容（万一混进了私钥）一律不写。
import { X509Certificate } from 'node:crypto';

/** 连接文件在安装包 resources 目录下的文件名（和使用端的 CONNECTION_FILE_NAME 一致）。 */
export const CONNECTION_FILE_NAME = 'deepsea-connection.json';

/** 一个 CERTIFICATE 块：BEGIN 行、正文（只有 base64 字符和空白，跨不进别的块）、END 行。同使用端的规则。 */
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]*?-----END CERTIFICATE-----/g;

/** 取出文本里的每个 CERTIFICATE 块（含 BEGIN、END 两行），按出现的顺序；别的内容丢掉。 */
export function certificateBlocks(text: string): string[] {
  return text.match(CERT_BLOCK_RE) ?? [];
}

/** 和使用端读连接文件时的规则一致：wss://、有主机名、没有用户名密码、路径正好 /client、没有查询串和锚点。 */
function validUrl(url: string): boolean {
  if (!url.startsWith('wss://') || url.trim() !== url) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'wss:' && u.hostname !== '' && u.username === '' && u.password === '' && u.pathname === '/client' && u.search === '' && u.hash === '';
}

/** 能解析成 X.509 的证书块；一个也没有时抛错。 */
function certificates(caText: string): string[] {
  const blocks = certificateBlocks(caText);
  if (blocks.length === 0) throw new Error('CA 文件里没有证书块');
  for (const b of blocks) {
    try {
      new X509Certificate(b);
    } catch {
      throw new Error('CA 文件里的证书块解析不了');
    }
  }
  return blocks;
}

/**
 * 连接文件的全文（JSON，键的顺序 v、url、caPem）。caPem 是 caText 里的 CERTIFICATE 块，用 \n 连起来、末尾一个 \n。
 * url 不合规（不是 wss://、路径不是 /client、带用户名密码或查询串）或 caText 里一个证书块也没有时抛错（信息不含内容）。
 */
export function renderConnectionFile(url: string, caText: string): string {
  if (!validUrl(url)) throw new Error('网关地址不合规：要以 wss:// 开头、路径是 /client');
  const caPem = `${certificates(caText).join('\n')}\n`;
  return JSON.stringify({ v: 1, url, caPem });
}

/**
 * CA 的 SHA-256 指纹：第一个 CERTIFICATE 块的 DER 的 SHA-256，大写十六进制、冒号分隔
 * （和 node:crypto 的 new X509Certificate(pem).fingerprint256 相同）。没有证书块时抛错。
 */
export function caFingerprint(caText: string): string {
  return new X509Certificate(certificates(caText)[0]!).fingerprint256;
}
