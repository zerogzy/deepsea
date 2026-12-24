// 使用端入口上的子账号 API：/client/api/*（p2-manager design.md 决策 6；规格 sub-accounts）。
//
// 通用规则，按这个顺序查：
//   1. 路径不是下面四个之一 → 404 {error:'not_found'}；
//   2. 不是 POST → 405 {error:'method_not_allowed'}；
//   3. Content-Type 不是 application/json（可以带 ; charset=...）→ 415 {error:'unsupported_media_type'}；
//   4. 请求体超过 MAX_CLIENT_BODY_BYTES → 413 {error:'too_large'}；不是 JSON 或字段不对 → 400 {error:'bad_request'}。
//      没有请求体的接口（ticket、logout）请求体可以为空，也可以是 JSON 对象。
// 响应都是 JSON：出错时 {error, ...}（没有 message，使用端自己按 error 显示），都带 Cache-Control: no-store。
//
//   login    {username, password, clientVersion?}      → 200 {refreshToken, expiresAt(ISO)}
//            401 {error:'bad_credentials'}（用户名不存在和密码不对逐字节相同）；403 {error:'disabled'}；
//            423 {error:'locked', retryAfterSec}；503 {error:'busy'}；429 {error:'too_many_attempts', retryAfterSec}（按来源地址，
//            login 和 password 都有，p3b-vm-access 决策 8）
//   ticket   Authorization: Bearer <refreshToken>      → 200 {ticket, expiresInMs, vm:{name}|null}
//            401 {error:'bad_credentials'|'expired'|'revoked'}
//   logout   Authorization: Bearer <refreshToken>      → 204；401 {error:'bad_credentials'}
//   password Authorization: Bearer <refreshToken> + {oldPassword, newPassword}
//            → 200 {refreshToken, expiresAt}；401 凭据不对；423 锁定；403 {error:'bad_credentials'}（旧密码不对）；
//              400 {error:'weak_password'}；503 busy
// Bearer 缺失、方案不对、为空都按 bad_credentials。登录审计的来源地址取 clientAddress（公网入口启用时是 PROXY 头里的地址，p3b-vm-access 决策 7）。
import type { IpThrottle } from './ip-throttle.ts';
import { clientAddress } from '../frp/proxy-protocol.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { lingerOnClose } from '../http-linger.ts';
import type { Logger } from '../log.ts';
import { bearerToken } from '../tokens.ts';
import type { SubAccountService } from './sub-accounts.ts';

export const CLIENT_API_PREFIX = '/client/api/';
export const MAX_CLIENT_BODY_BYTES = 16 * 1024;

export interface ClientApiDeps {
  accounts: SubAccountService;
  logger: Logger;
  /**
   * 按来源地址限制 login 和 password（p3b-vm-access 决策 8）：没有令牌时回 429，在算 scrypt、记用户名的失败次数之前。
   * 不给时不限制。
   */
  ipThrottles?: { login: IpThrottle; password: IpThrottle };
  /** 被限制的请求（每个地址每分钟最多一次）：记登录审计 rate_limited。 */
  onRateLimited?: (remote: string) => void;
}

type Reply = { status: number; body?: unknown };

class HttpError extends Error {
  override name = 'HttpError';
  readonly reply: Reply;
  constructor(status: number, error: string) {
    super(error);
    this.reply = { status, body: { error } };
  }
}

const ENDPOINTS = new Set(['login', 'ticket', 'logout', 'password']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isJsonType(header: string | undefined): boolean {
  if (header === undefined) return false;
  return header.split(';')[0]!.trim().toLowerCase() === 'application/json';
}

/**
 * 读完请求体；超过上限时抛 413，后面到的数据丢掉不存。不在这里销毁连接：413 带 connection: close 发出，
 * 响应写完后延迟关闭（lingerOnClose），分块发送、没有 Content-Length 的客户端也能收到 413（第 1 轮审查 A5）。
 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > MAX_CLIENT_BODY_BYTES) {
      lingerOnClose(req.socket);
      reject(new HttpError(413, 'too_large'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_CLIENT_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        lingerOnClose(req.socket);
        reject(new HttpError(413, 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseBody(buf: Buffer, optional: boolean): Record<string, unknown> {
  if (buf.length === 0) {
    if (optional) return {};
    throw new HttpError(400, 'bad_request');
  }
  let v: unknown;
  try {
    v = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'bad_request');
  }
  if (!isRecord(v)) throw new HttpError(400, 'bad_request');
  return v;
}

function send(res: ServerResponse, r: Reply, close = false): void {
  if (res.headersSent) return;
  const payload = r.body === undefined ? undefined : Buffer.from(JSON.stringify(r.body), 'utf8');
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': String(payload?.length ?? 0),
  };
  if (payload !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
  if (close) headers.connection = 'close';
  res.writeHead(r.status, headers);
  res.end(payload);
}

const err = (status: number, error: string, extra: Record<string, unknown> = {}): Reply => ({ status, body: { error, ...extra } });

/** 返回处理 /client/api/* 的函数；调用方只把这个前缀下的请求交给它。 */
export function createClientApi(deps: ClientApiDeps): (req: IncomingMessage, res: ServerResponse) => void {
  const { accounts, logger } = deps;

  const handle = async (req: IncomingMessage): Promise<Reply> => {
    const pathname = new URL(req.url ?? '/', 'https://localhost').pathname;
    const name = pathname.startsWith(CLIENT_API_PREFIX) ? pathname.slice(CLIENT_API_PREFIX.length) : '';
    if (!ENDPOINTS.has(name)) throw new HttpError(404, 'not_found');
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    if (!isJsonType(req.headers['content-type'])) throw new HttpError(415, 'unsupported_media_type');
    const raw = await readBody(req);

    // 按来源地址限制（决策 8）：被限制的请求不看请求体、不校验密码、不计入按用户名的失败次数
    const ipThrottle = name === 'login' ? deps.ipThrottles?.login : name === 'password' ? deps.ipThrottles?.password : undefined;
    if (ipThrottle !== undefined) {
      const remote = clientAddress(req.socket) ?? 'unknown';
      const t = ipThrottle.take(remote);
      if (!t.ok) {
        if (t.audit) deps.onRateLimited?.(remote);
        return err(429, 'too_many_attempts', { retryAfterSec: t.retryAfterSec });
      }
    }

    if (name === 'login') {
      const b = parseBody(raw, false);
      const { username, password, clientVersion } = b;
      if (typeof username !== 'string' || typeof password !== 'string') return err(400, 'bad_request');
      if (clientVersion !== undefined && typeof clientVersion !== 'string') return err(400, 'bad_request');
      const r = await accounts.login(username, password, {
        ...(clientAddress(req.socket) !== undefined ? { remote: clientAddress(req.socket) } : {}),
        ...(clientVersion !== undefined ? { clientVersion } : {}),
      });
      if (r.ok) return { status: 200, body: { refreshToken: r.refreshToken, expiresAt: new Date(r.expiresAt).toISOString() } };
      if (r.error === 'locked') return err(423, 'locked', { retryAfterSec: r.retryAfterSec });
      if (r.error === 'disabled') return err(403, 'disabled');
      if (r.error === 'busy') return err(503, 'busy');
      return err(401, 'bad_credentials');
    }

    const token = bearerToken(req.headers.authorization);
    if (name === 'password') {
      const b = parseBody(raw, false);
      const { oldPassword, newPassword } = b;
      if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') return err(400, 'bad_request');
      if (token === undefined) return err(401, 'bad_credentials');
      const r = await accounts.changePassword(token, oldPassword, newPassword);
      if (r.ok) return { status: 200, body: { refreshToken: r.refreshToken, expiresAt: new Date(r.expiresAt).toISOString() } };
      switch (r.error) {
        case 'locked':
          return err(423, 'locked', { retryAfterSec: r.retryAfterSec });
        case 'wrong_password':
          return err(403, 'bad_credentials');
        case 'weak_password':
          return err(400, 'weak_password');
        case 'busy':
          return err(503, 'busy');
        default:
          return err(401, r.error);
      }
    }

    // ticket、logout：请求体可以为空，也可以是 JSON 对象
    parseBody(raw, true);
    if (token === undefined) return err(401, 'bad_credentials');
    if (name === 'ticket') {
      const r = accounts.ticket(token);
      if (!r.ok) return err(401, r.error);
      return { status: 200, body: { ticket: r.ticket, expiresInMs: r.expiresInMs, vm: r.vm } };
    }
    const remote = clientAddress(req.socket);
    const r = accounts.logout(token, remote !== undefined ? { remote } : {});
    return r.ok ? { status: 204 } : err(401, r.error);
  };

  return (req, res) => {
    handle(req).then(
      (r) => send(res, r),
      (e: unknown) => {
        if (e instanceof HttpError) {
          send(res, e.reply, true);
          return;
        }
        logger.error('client_api_error', { errorName: e instanceof Error ? e.name : typeof e });
        send(res, err(500, 'internal'), true);
      },
    );
  };
}
