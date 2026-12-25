// 管理后台的 HTTP 服务器（p2-manager design.md 决策 7）。只监听 127.0.0.1（app.ts 负责）。
//
// 每个请求按这个顺序处理：
//   1. Host 头必须是 `127.0.0.1:<实际端口>` 或 `localhost:<实际端口>`（localhost 不区分大小写），否则 421 misdirected。
//      防 DNS 重绑定，静态文件也查。
//   2. /admin/api/* 下改数据的请求（POST、PUT、PATCH、DELETE）：Origin 必须是 `http://127.0.0.1:<端口>` 或
//      `http://localhost:<端口>`，没有 Origin 也拒绝（403 bad_origin）；必须带 `X-DeepSea-Admin: 1`（403 missing_header）。
//      登录也一样。
//   3. /admin/api/* 下除了不要登录的路由（auth: false，只有登录），先查会话 cookie，没有或无效 401 unauthorized。
//      在找路由之前查：没登录时不管路径存不存在都回 401，不透露有哪些接口。
//   4. 按路由找处理函数：没有匹配的路径 404 not_found，路径对但方法不对 405 method_not_allowed。
//   5. 解析 JSON 请求体（超过 MAX_BODY_BYTES 回 413 too_large，不是 JSON 回 400 bad_request），调处理函数。
//      处理函数抛出的异常回 500 internal，日志只记异常类型名。
// /admin/api 以外的路径是后台网页的静态文件（决策 7「网页」）：只认 UI_FILES 表里的几个路径，按表找 admin/ui/ 下的文件，
// 不按请求路径拼文件路径；Content-Type 按表写死；只收 GET、HEAD（别的方法 405）；表里没有的路径 404。也要先过 Host 检查。
// 不回任何 CORS 头。所有响应带 X-Content-Type-Options: nosniff、X-Frame-Options: DENY、Referrer-Policy: no-referrer、
// Cache-Control: no-store，以及决策 7 的 CSP。
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { lingerOnClose } from '../http-linger.ts';
import type { Logger } from '../log.ts';
import { apiError, MAX_BODY_BYTES } from './http.ts';
import type { AdminPrincipal, ApiResponse, Route } from './http.ts';

export const ADMIN_HEADER = 'x-deepsea-admin';

export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

export interface AdminServerOptions {
  logger: Logger;
  /** 按 cookie 头找出当前管理员；没有有效会话时为 undefined。 */
  authenticate(cookieHeader: string | undefined): AdminPrincipal | undefined;
}

export interface AdminServer {
  readonly server: Server;
  /** 加路由。后面的组各自加自己的。 */
  register(routes: readonly Route[]): void;
  /** 监听后告诉它实际端口（Host 和 Origin 检查要用）。 */
  setPort(port: number): void;
}

const API_PREFIX = '/admin/api/';

const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';

/** 后台网页的静态文件：请求路径 → admin/ui/ 下的文件名和 Content-Type。 */
export const UI_FILES: Readonly<Record<string, { file: string; contentType: string }>> = {
  '/': { file: 'index.html', contentType: HTML },
  '/index.html': { file: 'index.html', contentType: HTML },
  '/app.js': { file: 'app.js', contentType: JS },
  '/dom.js': { file: 'dom.js', contentType: JS },
  '/link-check.js': { file: 'link-check.js', contentType: JS },
  '/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', contentType: 'image/svg+xml' },
};

const UI_DIR = new URL('./ui/', import.meta.url);
const uiCache = new Map<string, string>();

/** 读 admin/ui/ 下的一个文件（第一次读后缓存）。文件名只来自 UI_FILES。 */
function uiFile(file: string): string {
  let content = uiCache.get(file);
  if (content === undefined) {
    content = readFileSync(new URL(file, UI_DIR), 'utf8');
    uiCache.set(file, content);
  }
  return content;
}
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': CSP,
};

/** 路由的路径模式拆成段；`:name` 段匹配任意一段非空值。 */
interface CompiledRoute {
  route: Route;
  segments: string[];
}

class BadRequest extends Error {
  override name = 'BadRequest';
  readonly status: number;
  readonly error: string;
  constructor(status: number, error: string) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

/** 段数相同、固定段相等时匹配，返回参数；`%` 编码不对时抛 BadRequest。 */
function matchSegments(segments: readonly string[], parts: readonly string[]): Record<string, string> | undefined {
  if (segments.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const part = parts[i]!;
    if (seg.startsWith(':')) {
      if (part === '') return undefined;
      try {
        params[seg.slice(1)] = decodeURIComponent(part);
      } catch {
        throw new BadRequest(400, 'bad_request');
      }
    } else if (seg !== part) {
      return undefined;
    }
  }
  return params;
}

/**
 * 读完请求体：超过上限时抛 BadRequest(413)，后面到的数据丢掉不存。不在这里销毁连接：413 带 connection: close 发出，
 * 响应写完后延迟关闭（lingerOnClose），分块发送、没有 Content-Length 的客户端也能收到 413（第 1 轮审查 A5）。
 */
function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > MAX_BODY_BYTES) {
      lingerOnClose(req.socket);
      reject(new BadRequest(413, 'too_large'));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        lingerOnClose(req.socket);
        reject(new BadRequest(413, 'too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf: Buffer): unknown {
  if (buf.length === 0) return undefined;
  try {
    return JSON.parse(buf.toString('utf8')) as unknown;
  } catch {
    throw new BadRequest(400, 'bad_request');
  }
}

function send(res: ServerResponse, r: ApiResponse, close = false): void {
  if (res.headersSent) return;
  const headers: Record<string, string | string[]> = { ...SECURITY_HEADERS, ...r.headers };
  let payload: Buffer | undefined;
  if (r.bytes !== undefined) {
    headers['content-type'] = r.bytes.contentType;
    payload = r.bytes.content;
  } else if (r.text !== undefined) {
    headers['content-type'] = r.text.contentType;
    payload = Buffer.from(r.text.content, 'utf8');
  } else if (r.body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    payload = Buffer.from(JSON.stringify(r.body), 'utf8');
  }
  headers['content-length'] = String(payload?.length ?? 0);
  if (close) headers.connection = 'close';
  res.writeHead(r.status, headers);
  res.end(payload);
}

export function createAdminServer(options: AdminServerOptions): AdminServer {
  const routes: CompiledRoute[] = [];
  let port = -1;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? 'GET';
    if (!isAllowedHost(req.headers.host, port)) {
      send(res, apiError(421, 'misdirected'), true);
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      send(res, apiError(400, 'bad_request'), true);
      return;
    }
    const pathname = url.pathname;
    if (!pathname.startsWith(API_PREFIX)) {
      const entry = Object.hasOwn(UI_FILES, pathname) ? UI_FILES[pathname] : undefined;
      if (entry === undefined) send(res, apiError(404, 'not_found'));
      else if (method !== 'GET' && method !== 'HEAD') send(res, apiError(405, 'method_not_allowed'));
      else send(res, { status: 200, text: { contentType: entry.contentType, content: uiFile(entry.file) } });
      return;
    }
    if (MUTATING.has(method)) {
      const origin = req.headers.origin;
      if (!isAllowedOrigin(typeof origin === 'string' ? origin : undefined, port)) {
        send(res, apiError(403, 'bad_origin'), true);
        return;
      }
      if (req.headers[ADMIN_HEADER] !== '1') {
        send(res, apiError(403, 'missing_header'), true);
        return;
      }
    }

    const parts = pathname.split('/');
    let matched: { route: Route; params: Record<string, string> } | undefined;
    let pathMatched = false;
    for (const c of routes) {
      const params = matchSegments(c.segments, parts);
      if (params === undefined) continue;
      pathMatched = true;
      if (c.route.method === method) {
        matched = { route: c.route, params };
        break;
      }
    }

    let admin: AdminPrincipal | undefined;
    if (matched?.route.auth !== false) {
      admin = options.authenticate(req.headers.cookie);
      if (admin === undefined) {
        send(res, apiError(401, 'unauthorized'), true);
        return;
      }
    }
    if (matched === undefined) {
      send(res, pathMatched ? apiError(405, 'method_not_allowed') : apiError(404, 'not_found'), true);
      return;
    }

    const body = MUTATING.has(method) ? parseJson(await readBody(req)) : undefined;
    const r = await matched.route.handler({
      method,
      path: pathname,
      params: matched.params,
      query: url.searchParams,
      body,
      ...(admin !== undefined ? { admin } : {}),
    });
    send(res, r);
  };

  // requireHostHeader: false：没有 Host 的请求也交给上面的检查，回 421（Node 默认自己回 400）
  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof BadRequest) {
        send(res, apiError(err.status, err.error), true);
        return;
      }
      options.logger.error('admin_api_error', { errorName: err instanceof Error ? err.name : typeof err });
      send(res, apiError(500, 'internal'), true);
    });
  });

  return {
    server,
    register(more) {
      for (const route of more) routes.push({ route, segments: route.pattern.split('/') });
    },
    setPort(p) {
      port = p;
    },
  };
}

/** Host 头是否合格（导出给单元测试）。 */
export function isAllowedHost(host: string | undefined, port: number): boolean {
  if (host === undefined || port < 0) return false;
  const h = host.toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

/** Origin 头是否合格（导出给单元测试）。 */
export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined || port < 0) return false;
  const o = origin.toLowerCase();
  return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
}
