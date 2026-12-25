// 安装包自带的连接信息（p3b-vm-access design.md 决策 11；规格 client-package「连接文件的格式」、desktop-client「安装包自带
// 连接信息」「手选的 CA 文件只保存证书」）。
//
// - 连接文件是 JSON：{"v":1,"url":"wss://<主机>:<端口>/client","caPem":"-----BEGIN CERTIFICATE-----…"}，只有这三个键；
//   url 以 wss:// 开头、路径是 /client；caPem 里是一个或多个 CERTIFICATE 块，块之外只能有空白；
// - 打包脚本（client/scripts/dist.mts --connection）和使用端主进程都用 parseConnectionFile 校验；
// - 错误信息只写哪个字段不合规，不回显字段的内容（caPem 里可能混进了私钥）；
// - 取 CERTIFICATE 块的 certificateBlocks 也给登录页选 CA 文件用：只把证书块交给 ConnectionManager，私钥等其他内容丢掉；
// - 文件位置：打包后是 process.resourcesPath 下的 deepsea-connection.json；没打包时只认环境变量 DEEPSEA_CONNECTION_FILE（测试用），
//   没设就当作没有连接文件。
import { X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 连接文件在安装包 resources 目录下的文件名。 */
export const CONNECTION_FILE_NAME = 'deepsea-connection.json';

/** 没打包时指定连接文件位置的环境变量（只给测试用；打包后不认）。 */
export const CONNECTION_FILE_ENV = 'DEEPSEA_CONNECTION_FILE';

/** 连接文件的大小上限：再大的不是正常的连接文件，按损坏处理，不读进内存。 */
export const MAX_CONNECTION_FILE_BYTES = 1024 * 1024;

/** 校验通过的连接信息。 */
export interface BundledConnection {
  /** 网关地址，wss://<主机>:<端口>/client。 */
  url: string;
  /** 只含 CERTIFICATE 块的 PEM（原文）。 */
  caPem: string;
}

/** 哪一处不合规：不是 JSON 对象、v 不是 1、url、caPem、有多余的键。 */
export type ConnectionFileField = 'json' | 'v' | 'url' | 'caPem' | 'extra';

export type ConnectionFileResult =
  | { ok: true; connection: BundledConnection }
  /** message 是给人看的中文，写明是哪个字段（url、caPem……），不含字段的内容。 */
  | { ok: false; field: ConnectionFileField; message: string };

/** 连接文件里只能有的键。 */
const KEYS = new Set(['v', 'url', 'caPem']);

/** 一个 CERTIFICATE 块：BEGIN 行、正文（只有 base64 字符和空白，跨不进别的块）、END 行。 */
const CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]*?-----END CERTIFICATE-----/g;

const fail = (field: ConnectionFileField, message: string): ConnectionFileResult => ({ ok: false, field, message });

/** 校验连接文件的全文。 */
export function parseConnectionFile(text: string): ConnectionFileResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail('json', '连接文件不是合法的 JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return fail('json', '连接文件必须是一个 JSON 对象');
  const r = raw as Record<string, unknown>;
  // 不回显键名：只说有多余的键
  if (Object.keys(r).some((k) => !KEYS.has(k))) return fail('extra', '连接文件里有多余的键，只能有 v、url、caPem');
  if (r.v !== 1) return fail('v', 'v 必须是 1');
  const url = typeof r.url === 'string' ? bundledUrl(r.url) : null;
  if (url === null) return fail('url', 'url 必须以 wss:// 开头、路径是 /client');
  if (typeof r.caPem !== 'string' || !onlyCertificates(r.caPem)) return fail('caPem', 'caPem 必须是一个或多个 CERTIFICATE 块，不能有别的内容');
  return { ok: true, connection: { url, caPem: r.caPem } };
}

/** url 合规时原样返回，否则 null。路径必须正好是 /client（不像登录页那样自动补）。 */
function bundledUrl(url: string): string | null {
  if (!url.startsWith('wss://') || url.trim() !== url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'wss:' || u.hostname === '' || u.username !== '' || u.password !== '') return null;
  if (u.pathname !== '/client' || u.search !== '' || u.hash !== '') return null;
  return url;
}

/** 至少一个 CERTIFICATE 块、块之外只有空白、每个块都能解析成 X.509 证书。 */
function onlyCertificates(pem: string): boolean {
  const blocks = certificateBlocks(pem);
  if (blocks.length === 0) return false;
  if (pem.replace(CERT_BLOCK_RE, '').trim() !== '') return false;
  for (const b of blocks) {
    try {
      new X509Certificate(b);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * 取出文本里的每个 CERTIFICATE 块（`-----BEGIN CERTIFICATE-----` 到 `-----END CERTIFICATE-----`，含这两行），按出现的顺序；
 * 块之外的内容（私钥块、注释……）丢掉。一个也没有时返回空数组。
 */
export function certificateBlocks(text: string): string[] {
  return text.match(CERT_BLOCK_RE) ?? [];
}

/** 使用端启动时连接文件的情况：没有、合规、在但不合规。 */
export type BundledState = { kind: 'none' } | { kind: 'ok'; connection: BundledConnection } | { kind: 'broken' };

/**
 * 连接文件的位置：打包后是 resourcesPath 下的 CONNECTION_FILE_NAME；没打包时是环境变量 CONNECTION_FILE_ENV 的值，
 * 没设（或为空）时为 null（没有连接文件）。
 */
export function connectionFilePath(options: { packaged: boolean; resourcesPath: string; env: Record<string, string | undefined> }): string | null {
  if (options.packaged) return path.join(options.resourcesPath, CONNECTION_FILE_NAME);
  const fromEnv = options.env[CONNECTION_FILE_ENV];
  return fromEnv === undefined || fromEnv === '' ? null : fromEnv;
}

/**
 * 读连接文件：file 为 null 或文件不存在 → none；读到并校验通过 → ok；读不了、超过 MAX_CONNECTION_FILE_BYTES、
 * 不合规 → broken。不抛出。
 */
export function loadBundledConnection(file: string | null): BundledState {
  if (file === null) return { kind: 'none' };
  let text: string;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_CONNECTION_FILE_BYTES) return { kind: 'broken' };
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return (err as { code?: unknown } | null)?.code === 'ENOENT' ? { kind: 'none' } : { kind: 'broken' };
  }
  const r = parseConnectionFile(text);
  return r.ok ? { kind: 'ok', connection: r.connection } : { kind: 'broken' };
}
