// 读 frpc 的状态（p3b-vm-access design.md 决策 7「状态」；规格 public-entry「公网入口的状态和原因」）。
//
// frpc 的状态接口只听 127.0.0.1，用户名 deepsea、密码每次启动 frpc 时现生成。GET /api/status 的结果里代理 deepsea-client 的
// status 是 running → connected；否则 → disconnected，原因取 frpc 最近一条 [W] 或 [E] 日志行（去掉时间戳，截到 200 字符）。
import http from 'node:http';
import { FRP_ADMIN_USER, FRP_PROXY_NAME } from './config.ts';

export type PublicEntryStatus = 'disabled' | 'invalid_binary' | 'starting' | 'connected' | 'disconnected';

export const STATUS_POLL_MS = 10_000;
export const REASON_MAX_CHARS = 200;
/** 一次读状态的期限。 */
export const STATUS_REQUEST_TIMEOUT_MS = 3_000;
/** 状态接口回应的上限（字节）：只有一个代理，正常不到 1 KiB。 */
const STATUS_BODY_MAX = 64 * 1024;

/** 读一次状态接口：deepsea-client 是 running 时为 true；接口连不上、回的不是 200、没有这个代理，都为 false。 */
export async function proxyRunning(adminPort: number, password: string, timeoutMs: number = STATUS_REQUEST_TIMEOUT_MS): Promise<boolean> {
  const body = await new Promise<string | undefined>((resolve) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port: adminPort,
        path: '/api/status',
        auth: `${FRP_ADMIN_USER}:${password}`,
        timeout: timeoutMs,
        agent: false,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > STATUS_BODY_MAX) {
            req.destroy();
            resolve(undefined);
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => resolve(undefined));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(undefined));
  });
  if (body === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null) return false;
  // 结果按代理类型分组：{"tcp": [{name, status, ...}], ...}
  for (const group of Object.values(parsed as Record<string, unknown>)) {
    if (!Array.isArray(group)) continue;
    for (const p of group) {
      if (typeof p === 'object' && p !== null && (p as Record<string, unknown>)['name'] === FRP_PROXY_NAME) {
        return (p as Record<string, unknown>)['status'] === 'running';
      }
    }
  }
  return false;
}

const TIMESTAMP_RE = /^\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*/;

/** 从 frpc 最近的日志行里取原因：最后一条 [W] 或 [E]，去掉开头的时间戳，截到 REASON_MAX_CHARS。没有时为 undefined。 */
export function reasonFromLines(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('[W]') && !line.includes('[E]')) continue;
    const text = line.replace(TIMESTAMP_RE, '').trim();
    if (text === '') continue;
    return [...text].slice(0, REASON_MAX_CHARS).join('');
  }
  return undefined;
}
