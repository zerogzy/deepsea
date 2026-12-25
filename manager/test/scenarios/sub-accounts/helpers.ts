// sub-accounts 场景测试共用的小工具（不是测试文件）。只依赖测试脚手架、client-core 的 account-api 和 node 自带模块，
// 不依赖管理端的子账号实现。
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { expect } from 'vitest';
import type { AccountEndpoint } from '../../../../packages/client-core/src/account-api.ts';
import type { AdminClient, AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;

/** 记住登录的凭据和票据的格式（规格 sub-accounts）。 */
export const REFRESH_RE = /^deepsea_rt_[A-Za-z0-9_-]{43}$/;
export const TICKET_RE = /^deepsea_tk_[A-Za-z0-9_-]{43}$/;

/** 一次本机回环 HTTPS 请求最多等多久（登录要算一次 scrypt，排队时可能更久）。 */
export const REQUEST_DEADLINE_MS = 3_000;

/** client-core account-api 的端点。 */
export function ep(m: TestManager): AccountEndpoint {
  return { base: m.clientApiBase, ca: m.ca };
}

/**
 * 数据目录下哪些文件里出现了 needle（按 UTF-8 字节找）。自己递归，跳过符号链接；
 * 含 deepsea.db、deepsea.db-wal、deepsea.db-shm 和证书等所有普通文件。
 */
export function filesContaining(dir: string, needle: string): string[] {
  const bytes = Buffer.from(needle, 'utf8');
  if (bytes.length === 0) throw new Error('filesContaining: needle 不能为空');
  const hits: string[] = [];
  let files = 0;
  const walk = (sub: string): void => {
    for (const name of readdirSync(path.join(dir, sub))) {
      const rel = path.join(sub, name);
      const full = path.join(dir, rel);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(rel);
      else if (st.isFile()) {
        files++;
        if (readFileSync(full).includes(bytes)) hits.push(rel);
      }
    }
  };
  walk('');
  // 防止目录读错了（比如读成空目录）时断言空过：数据目录里至少有数据库和证书
  if (files === 0) throw new Error(`filesContaining: ${dir} 下没有文件`);
  return hits;
}

/** 断言数据目录下找不到 secret（列出 secret 时不打印原文，只打印长度）。 */
export function expectNotInDataDir(m: TestManager, secret: string, label: string): void {
  const hits = filesContaining(m.dir, secret);
  expect(hits, `${label}（长度 ${secret.length}）出现在数据目录的文件里`).toEqual([]);
}

/** 使用端入口上的一次原始 HTTPS 响应。 */
export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** 原始的响应头，[名, 值, 名, 值, ...]，保留顺序和大小写。 */
  rawHeaders: string[];
  body: Buffer;
}

export interface RawRequestOptions {
  method?: string;
  /** 请求体：字符串按 UTF-8 发；对象按 JSON 发。不给时不带请求体（Content-Length: 0）。 */
  body?: string | Buffer | object;
  /** Content-Type，默认 application/json；null 表示不带。 */
  contentType?: string | null;
  /** Authorization: Bearer <token>。 */
  bearer?: string;
  headers?: Record<string, string>;
}

/** 用 node:https 直接向使用端入口发一个请求（连 localhost:<端口>，只信任管理端的 CA）。 */
export function clientRaw(m: TestManager, urlPath: string, o: RawRequestOptions = {}): Promise<RawResponse> {
  const payload =
    o.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(o.body)
        ? o.body
        : Buffer.from(typeof o.body === 'string' ? o.body : JSON.stringify(o.body), 'utf8');
  const headers: Record<string, string> = { 'content-length': String(payload.length) };
  const contentType = o.contentType === undefined ? 'application/json' : o.contentType;
  if (contentType !== null) headers['content-type'] = contentType;
  if (o.bearer !== undefined) headers.authorization = `Bearer ${o.bearer}`;
  Object.assign(headers, o.headers);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: 'localhost',
        port: m.app.clientEntry.port,
        servername: 'localhost',
        ca: m.ca,
        method: o.method ?? 'POST',
        path: urlPath,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`请求 ${urlPath} 超过 ${REQUEST_DEADLINE_MS} 毫秒`)), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

/** 原始响应体按 JSON 解析（不是 JSON 时为 undefined）。 */
export function jsonOf(res: RawResponse): any {
  try {
    return JSON.parse(res.body.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** 原始响应头去掉 date 后的 [名, 值] 列表（名转小写，保留顺序）。 */
export function headersWithoutDate(res: RawResponse): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
    const name = res.rawHeaders[i]!.toLowerCase();
    if (name !== 'date') out.push([name, res.rawHeaders[i + 1]!]);
  }
  return out;
}

/** 后台建子账号，断言 201，返回 ID。 */
export async function adminCreate(s: AdminClient, username: string, password: string): Promise<number> {
  const res = await s.post('/admin/api/sub-accounts', { username, password });
  expect(res.status, `建子账号 ${username}`).toBe(201);
  return res.body.id as number;
}

/** 后台列出子账号的用户名（按 ID 顺序）。 */
export async function listUsernames(s: AdminClient): Promise<string[]> {
  const res: AdminHttpResponse = await s.get('/admin/api/sub-accounts');
  expect(res.status).toBe(200);
  return (res.body.subAccounts as Array<{ username: string }>).map((a) => a.username);
}

/** refresh_tokens 表的行数（只读，用来确认"不签发凭据"）。 */
export function refreshTokenRows(m: TestManager): number {
  const row = m.store.db.prepare('SELECT COUNT(*) AS n FROM refresh_tokens').get() as { n: number };
  return Number(row.n);
}
