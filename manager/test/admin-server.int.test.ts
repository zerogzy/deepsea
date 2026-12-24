// 集成测试：后台服务器的请求体、路由参数和异常处理（p2-manager 任务 5.4，design.md 决策 7）。
// 直接起 createAdminServer（127.0.0.1:0），处理函数是测试自己的。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { MAX_BODY_BYTES } from '../src/admin/http.ts';
import type { ApiRequest } from '../src/admin/http.ts';
import { createAdminServer } from '../src/admin/server.ts';
import type { AdminServer } from '../src/admin/server.ts';
import { createLogger } from '../src/log.ts';

let current: AdminServer | undefined;
afterEach(async () => {
  const s = current;
  current = undefined;
  if (s === undefined) return;
  await new Promise<void>((resolve) => {
    s.server.close(() => resolve());
    s.server.closeAllConnections();
  });
});

async function start(): Promise<{ base: string; port: number; seen: ApiRequest[]; logs: string[] }> {
  const seen: ApiRequest[] = [];
  const logs: string[] = [];
  const s = createAdminServer({
    logger: createLogger((l) => logs.push(l)),
    authenticate: (cookie) => (cookie === 'moor_admin=ok' ? { adminId: 1, username: 'admin', sessionHash: 'h' } : undefined),
  });
  s.register([
    { method: 'POST', pattern: '/admin/api/echo/:name', handler: (req) => (seen.push(req), { status: 200, body: { ok: true } }) },
    {
      method: 'GET',
      pattern: '/admin/api/boom',
      handler: () => {
        const e = new Error('moor-test-secret-in-message');
        e.name = 'MoorTestBoom';
        throw e;
      },
    },
    { method: 'POST', pattern: '/admin/api/open', auth: false, handler: () => ({ status: 204 }) },
  ]);
  current = s;
  await new Promise<void>((resolve) => s.server.listen(0, '127.0.0.1', resolve));
  const port = (s.server.address() as AddressInfo).port;
  s.setPort(port);
  return { base: `http://127.0.0.1:${port}`, port, seen, logs };
}

const mutating = (base: string, body: string | Uint8Array, extra: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { origin: base, 'x-moor-admin': '1', cookie: 'moor_admin=ok', 'content-type': 'application/json', ...extra },
  body,
});

test('路由参数按 decodeURIComponent 解出，JSON 请求体交给处理函数', async () => {
  const { base, seen } = await start();
  const res = await fetch(`${base}/admin/api/echo/a%2Fb%20c?x=1`, mutating(base, JSON.stringify({ k: [1] })));
  expect(res.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.params).toEqual({ name: 'a/b c' });
  expect(seen[0]!.body).toEqual({ k: [1] });
  expect(seen[0]!.query.get('x')).toBe('1');
  expect(seen[0]!.admin?.adminId).toBe(1);
});

test('请求体不是 JSON 回 400 bad_request；% 编码不对回 400；都不调处理函数', async () => {
  const { base, seen } = await start();
  const bad = await fetch(`${base}/admin/api/echo/x`, mutating(base, '{not json'));
  expect(bad.status).toBe(400);
  expect(((await bad.json()) as { error: string }).error).toBe('bad_request');
  const enc = await fetch(`${base}/admin/api/echo/%E0%A4%A`, mutating(base, '{}'));
  expect(enc.status).toBe(400);
  expect(seen).toEqual([]);
});

test(`请求体超过 ${MAX_BODY_BYTES} 字节回 413 too_large，不调处理函数`, async () => {
  const { base, seen } = await start();
  const big = new Uint8Array(MAX_BODY_BYTES + 1).fill(0x20);
  const res = await fetch(`${base}/admin/api/echo/x`, mutating(base, big));
  expect(res.status).toBe(413);
  expect(((await res.json()) as { error: string }).error).toBe('too_large');
  // 正好上限的合法 JSON 可以
  const exact = `{"k":"${'a'.repeat(MAX_BODY_BYTES - 8)}"}`;
  expect(Buffer.byteLength(exact)).toBe(MAX_BODY_BYTES);
  const ok = await fetch(`${base}/admin/api/echo/x`, mutating(base, exact));
  expect(ok.status).toBe(200);
  expect(seen).toHaveLength(1);
});

test('处理函数抛异常回 500 internal，日志只记异常类型名', async () => {
  const { base, logs } = await start();
  const res = await fetch(`${base}/admin/api/boom`, { headers: { cookie: 'moor_admin=ok' } });
  expect(res.status).toBe(500);
  const text = await res.text();
  expect(JSON.parse(text)).toMatchObject({ error: 'internal' });
  expect(text).not.toContain('moor-test-secret-in-message');
  const all = logs.join('\n');
  expect(all).toContain('MoorTestBoom');
  expect(all).not.toContain('moor-test-secret-in-message');
});

test('不要登录的路由不查会话；其余的没有会话回 401，不管路径存不存在', async () => {
  const { base } = await start();
  const noCookie = (p: string, method = 'POST'): Promise<Response> =>
    fetch(`${base}${p}`, { method, headers: { origin: base, 'x-moor-admin': '1' } });
  expect((await noCookie('/admin/api/open')).status).toBe(204);
  expect((await noCookie('/admin/api/echo/x')).status).toBe(401);
  expect((await noCookie('/admin/api/moor-test-nothing')).status).toBe(401);
  // 不要登录的路径换了方法，也要登录
  expect((await noCookie('/admin/api/open', 'DELETE')).status).toBe(401);
  // /admin/api 以外、不是网页静态文件的路径 404（`/` 是网页，见下一个用例）
  expect((await fetch(`${base}/moor-test-nothing`)).status).toBe(404);
});

test('网页的静态文件：表里的路径回固定的 Content-Type 和安全头，不要登录；别的路径（含穿越、编码过的）404；别的方法 405', async () => {
  const { base, port } = await start();
  for (const [p, type] of [
    ['/', 'text/html; charset=utf-8'],
    ['/index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'text/javascript; charset=utf-8'],
    ['/dom.js', 'text/javascript; charset=utf-8'],
    ['/link-check.js', 'text/javascript; charset=utf-8'],
    ['/style.css', 'text/css; charset=utf-8'],
    ['/favicon.svg', 'image/svg+xml'],
  ] as const) {
    const res = await fetch(`${base}${p}`);
    expect(res.status, p).toBe(200);
    expect(res.headers.get('content-type'), p).toBe(type);
    expect(res.headers.get('x-content-type-options'), p).toBe('nosniff');
    expect(res.headers.get('content-security-policy'), p).toContain("script-src 'self'");
    expect((await res.text()).length, p).toBeGreaterThan(0);
  }
  const html = await (await fetch(`${base}/`)).text();
  expect(html).toContain('data-testid="login-form"');
  // 内联脚本、内联样式、on* 属性都没有（CSP 会拦下）
  expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  expect(html).not.toMatch(/\son[a-z]+=/i);
  expect(html).not.toMatch(/\sstyle=/i);

  for (const p of ['/ui/index.html', '/../server.ts', '/%2e%2e/server.ts', '/app.js/', '/APP.JS', '/server.ts', '/admin/ui/app.js', '/index.html%00', '/toString', '/__proto__']) {
    const res = await fetch(`${base}${p}`);
    expect(res.status, p).toBe(404);
    expect(res.headers.get('content-type'), p).toContain('application/json');
  }
  const post = await fetch(`${base}/app.js`, { method: 'POST', headers: { origin: base } });
  expect(post.status).toBe(405);
  const head = await fetch(`${base}/app.js`, { method: 'HEAD' });
  expect(head.status).toBe(200);
  // 静态文件也要过 Host 检查（防 DNS 重绑定）
  const rebound = await new Promise<number>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/', headers: { host: `moor-test.example.invalid:${port}` } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
  expect(rebound).toBe(421);
});
