// 按来源地址的场景测试（p3b-vm-access 第 16 组）共用的小工具（不是测试文件）：从指定的本地地址向使用端入口发请求。
// 只依赖测试脚手架和 node 自带模块，不依赖管理端的实现。
//
// 使用端入口在测试里只监听 127.0.0.1（test-kit 的 clientEntry.host），所以连 127.0.0.1，本地地址用 127.0.0.x 造出不同的来源；
// 证书按 servername localhost 校验（证书的主机名是 localhost），只信任管理端的 CA。
import https from 'node:https';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { REQUEST_DEADLINE_MS } from './helpers.ts';

/** 测试里用到的几个来源地址（Windows 和 Linux 上 127.0.0.0/8 都能直接当本地地址用）。 */
export const ADDR_A = '127.0.0.9';
export const ADDR_B = '127.0.0.10';
export const ADDR_HOME = '127.0.0.1';

/** 规格「按来源地址限制登录尝试」的默认次数：每个地址每分钟 10 次。 */
export const DEFAULT_PER_MINUTE = 10;

export interface FromResponse {
  status: number;
  /** 响应体按 JSON 解析；不是 JSON 时为 undefined。 */
  json: any;
  text: string;
}

/** 从本地地址 from 向使用端入口 POST 一个 JSON 请求。 */
export function postFrom(m: TestManager, from: string, urlPath: string, body: object, bearer?: string): Promise<FromResponse> {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': String(payload.length) };
  if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: m.app.clientEntry.port,
        localAddress: from,
        servername: 'localhost',
        ca: m.ca,
        method: 'POST',
        path: urlPath,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          const text = Buffer.concat(chunks).toString('utf8');
          let json: unknown;
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error(`请求 ${urlPath}（来自 ${from}）超过 ${REQUEST_DEADLINE_MS} 毫秒`)), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

/** 从 from 登录。 */
export function loginFrom(m: TestManager, from: string, username: string, password: string): Promise<FromResponse> {
  return postFrom(m, from, '/client/api/login', { username, password });
}

/**
 * 从 from 用 n 个各不相同、都不存在的用户名登录（每个用户名一次，不会让哪个用户名被锁定），把这个地址的次数用掉。
 * 每次都断言回 401（还没被限制）。前缀 prefix 让不同用例、不同地址的用户名互不相同。
 */
export async function useUpLogins(m: TestManager, from: string, n: number, prefix = 'deepsea-test-nobody'): Promise<void> {
  for (let i = 1; i <= n; i++) {
    const r = await loginFrom(m, from, `${prefix}-${i}`, 'deepsea-test-wrong-pass');
    if (r.status !== 401) throw new Error(`用掉次数时 ${from} 的第 ${i} 次登录回 ${r.status}（${r.text}），应为 401`);
  }
}

/** 断言是 429 too_many_attempts，retryAfterSec 是 lo 到 hi 的整数；响应体只有这两个字段。 */
export function isTooMany(r: FromResponse, lo = 1, hi = 6): string | null {
  if (r.status !== 429) return `状态 ${r.status}（${r.text}），应为 429`;
  const j = r.json as Record<string, unknown> | undefined;
  if (j === undefined || j === null) return `响应体不是 JSON：${r.text}`;
  if (j.error !== 'too_many_attempts') return `error 为 ${String(j.error)}，应为 too_many_attempts`;
  const s = j.retryAfterSec;
  if (typeof s !== 'number' || !Number.isInteger(s) || s < lo || s > hi) return `retryAfterSec 为 ${String(s)}，应为 ${lo} 到 ${hi} 的整数`;
  const keys = Object.keys(j).sort().join(',');
  if (keys !== 'error,retryAfterSec') return `响应体的字段为 ${keys}，应只有 error、retryAfterSec`;
  return null;
}
