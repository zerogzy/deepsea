// 子账号 API 的客户端（p2-manager design.md 决策 6、16）：login、ticket、logout、changePassword。桌面应用和测试都用它。
//
// - 用 node:https，只信任传入的 CA（PEM），不关证书校验；ca 不含 PEM 证书时抛错（为空时 Node 会退回系统根证书）。
// - 地址从网关地址推出：`wss://h:p/client` → `https://h:p/client/api/`（accountApiBase）。
// - 管理端回了 HTTP 响应的，都以 AccountResult 返回（ok 为 false 时带 status 和 error，423 带 retryAfterSec）；
//   连不上、TLS 校验失败、超时、响应不是约定的 JSON，抛 AccountApiError：
//     kind 'tls'      证书校验失败（不受信任、主机名不对、过期）；
//     kind 'network'  连不上、连接被断开、超时；
//     kind 'bad_response' 状态码或响应体不是约定的样子。
// - 不记日志；凭据和密码只放在请求里，错误信息里不带它们。
import https from 'node:https';

export interface AccountEndpoint {
  /** `https://h:p/client/api/`，见 accountApiBase。 */
  base: string;
  /** 管理端 CA 证书的 PEM。 */
  ca: string;
  /** 每个请求的期限，默认 ACCOUNT_API_TIMEOUT_MS。 */
  timeoutMs?: number;
}

export const ACCOUNT_API_TIMEOUT_MS = 30_000;

export type AccountApiErrorKind = 'tls' | 'network' | 'bad_response';

export class AccountApiError extends Error {
  override name = 'AccountApiError';
  readonly kind: AccountApiErrorKind;
  constructor(kind: AccountApiErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export type AccountFailure = { ok: false; status: number; error: string; retryAfterSec?: number };
export type AccountResult<T> = ({ ok: true } & T) | AccountFailure;

export interface RefreshGrant {
  refreshToken: string;
  /** ISO 时间。 */
  expiresAt: string;
}

export interface TicketGrant {
  ticket: string;
  expiresInMs: number;
  vm: { name: string } | null;
}

/** 网关地址（wss://h:p/client）推出 API 的地址。不是 wss:// 或路径不是 /client 时抛错。 */
export function accountApiBase(gatewayUrl: string): string {
  const u = new URL(gatewayUrl);
  if (u.protocol !== 'wss:') throw new Error('gateway url must start with wss://');
  if (u.pathname !== '/client') throw new Error('gateway url path must be /client');
  return `https://${u.host}/client/api/`;
}

/** 证书校验失败的错误码（Node 的 TLS 错误）。 */
const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_SIGNATURE_FAILURE',
  'CERT_UNTRUSTED',
  'CERT_REJECTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 发一个 POST，返回状态码和解析后的 JSON（没有响应体时 undefined）。 */
function post(ep: AccountEndpoint, name: string, body: unknown, bearer?: string): Promise<{ status: number; json: unknown }> {
  if (!ep.ca.includes('-----BEGIN CERTIFICATE-----')) return Promise.reject(new Error('ca must be a PEM certificate'));
  const url = new URL(name, ep.base);
  if (url.protocol !== 'https:') return Promise.reject(new Error('account api base must be https://'));
  const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': String(payload.length) };
  if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
  const timeoutMs = ep.timeoutMs ?? ACCOUNT_API_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e: AccountApiError): void => {
      if (settled) return;
      settled = true;
      reject(e);
    };
    const req = https.request(url, { method: 'POST', headers, ca: ep.ca, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', () => fail(new AccountApiError('network', 'connection lost')));
      res.on('end', () => {
        if (settled) return;
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        if (text !== '') {
          try {
            json = JSON.parse(text) as unknown;
          } catch {
            fail(new AccountApiError('bad_response', `response is not JSON (${res.statusCode})`));
            return;
          }
        }
        settled = true;
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.setTimeout(timeoutMs, () => {
      fail(new AccountApiError('network', 'request timed out'));
      req.destroy();
    });
    req.on('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? '';
      fail(TLS_ERROR_CODES.has(code) ? new AccountApiError('tls', `certificate verification failed: ${code}`) : new AccountApiError('network', code || 'request failed'));
    });
    req.end(payload);
  });
}

/** 失败的响应换成 AccountFailure；不是 {error: string} 的抛 bad_response。 */
function failure(status: number, json: unknown): AccountFailure {
  if (!isRecord(json) || typeof json.error !== 'string') throw new AccountApiError('bad_response', `unexpected response (${status})`);
  const f: AccountFailure = { ok: false, status, error: json.error };
  if (typeof json.retryAfterSec === 'number') f.retryAfterSec = json.retryAfterSec;
  return f;
}

function refreshGrant(status: number, json: unknown): AccountResult<RefreshGrant> {
  if (status !== 200) return failure(status, json);
  if (!isRecord(json) || typeof json.refreshToken !== 'string' || typeof json.expiresAt !== 'string') {
    throw new AccountApiError('bad_response', 'unexpected response (200)');
  }
  return { ok: true, refreshToken: json.refreshToken, expiresAt: json.expiresAt };
}

export async function login(
  ep: AccountEndpoint,
  params: { username: string; password: string; clientVersion?: string },
): Promise<AccountResult<RefreshGrant>> {
  const r = await post(ep, 'login', params);
  return refreshGrant(r.status, r.json);
}

export async function ticket(ep: AccountEndpoint, refreshToken: string): Promise<AccountResult<TicketGrant>> {
  const r = await post(ep, 'ticket', {}, refreshToken);
  if (r.status !== 200) return failure(r.status, r.json);
  const j = r.json;
  const vmOk = isRecord(j) && (j.vm === null || (isRecord(j.vm) && typeof j.vm.name === 'string'));
  if (!isRecord(j) || typeof j.ticket !== 'string' || typeof j.expiresInMs !== 'number' || !vmOk) {
    throw new AccountApiError('bad_response', 'unexpected response (200)');
  }
  const vm = j.vm === null ? null : { name: (j.vm as { name: string }).name };
  return { ok: true, ticket: j.ticket, expiresInMs: j.expiresInMs, vm };
}

export async function logout(ep: AccountEndpoint, refreshToken: string): Promise<AccountResult<object>> {
  const r = await post(ep, 'logout', {}, refreshToken);
  if (r.status === 204) return { ok: true };
  return failure(r.status, r.json);
}

export async function changePassword(
  ep: AccountEndpoint,
  refreshToken: string,
  params: { oldPassword: string; newPassword: string },
): Promise<AccountResult<RefreshGrant>> {
  const r = await post(ep, 'password', params, refreshToken);
  return refreshGrant(r.status, r.json);
}
