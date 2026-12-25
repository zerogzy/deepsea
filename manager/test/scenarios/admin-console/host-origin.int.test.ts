// 场景测试：admin-console / 校验 Host 头、改数据的请求校验来源
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「校验 Host 头」「改数据的请求校验来源」，design.md 决策 7，
// tasks.md 5.1 的安全项（Host 的几种错法、Origin 的几种错法、登录本身也要求 Origin 和自定义头、GET 不要求 Origin、
// 会话 cookie 的属性、不回 CORS 头、每个响应带安全响应头）。
//
// 子账号的接口（POST /admin/api/sub-accounts、DELETE /admin/api/sub-accounts/<ID>）在第 6 组才有。按 server.ts 的检查顺序，
// Host（421）和 Origin、自定义头（403）在找路由之前，所以这里只断言 403、没执行：用 store 确认没建出子账号、子账号还在。
// 另外对这一组已有的 POST /admin/api/admins 做同样的检查，确认"不执行"对真正存在的接口也成立。
import { afterEach, expect, test } from 'vitest';
import { hashToken } from '../../../src/tokens.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminHttpResponse, TestManager } from '../../../../packages/test-kit/src/index.ts';

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

/** 子账号的用户名，用来确认 421 的响应里没有子账号的信息。 */
const SUB_USERNAME = 'deepsea-test-alice';

function insertSubAccount(m: TestManager): number {
  return m.store.subAccounts.insert({ username: SUB_USERNAME, passwordHash: 'x', disabled: false, createdAt: 0 }).id;
}

/** 响应里的 Set-Cookie 头（统一成数组）。 */
function setCookies(res: AdminHttpResponse): string[] {
  const v = res.headers['set-cookie'];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

/** 四个安全响应头都在。 */
function expectSecurityHeaders(res: AdminHttpResponse, label: string): void {
  expect(res.headers['x-content-type-options'], `${label} X-Content-Type-Options`).toBe('nosniff');
  expect(res.headers['x-frame-options'], `${label} X-Frame-Options`).toBe('DENY');
  expect(res.headers['referrer-policy'], `${label} Referrer-Policy`).toBe('no-referrer');
  expect(res.headers['cache-control'], `${label} Cache-Control`).toBe('no-store');
}

/** 没有任何 CORS 头。 */
function expectNoCors(res: AdminHttpResponse, label: string): void {
  expect(Object.keys(res.headers).filter((h) => h.toLowerCase().startsWith('access-control-')), label).toEqual([]);
}

test('admin-console / 校验 Host 头 / DNS 重绑定', async () => {
  mgr = await startTestManager();
  insertSubAccount(mgr);
  const s = await mgr.adminSession();
  const port = mgr.app.admin.port;

  const res = await mgr.adminRequest('GET', '/admin/api/sub-accounts', { cookie: s.cookie, host: `evil.example.invalid:${port}` });
  expect(res.status).toBe(421);
  expect(res.body?.error).toBe('misdirected');
  expect(res.text).not.toContain(SUB_USERNAME);
});

test('admin-console / 校验 Host 头 / Host 的各种错法都回 421，带着有效会话也不返回数据', async () => {
  mgr = await startTestManager();
  insertSubAccount(mgr);
  const s = await mgr.adminSession();
  const port = mgr.app.admin.port;

  // 对照：同一个会话用正确的 Host 能拿到数据
  const ok = await mgr.adminRequest('GET', '/admin/api/me', { cookie: s.cookie });
  expect(ok.status).toBe(200);
  expect(ok.body?.username).toBe(mgr.admin.username);
  // localhost 不区分大小写
  for (const host of [`localhost:${port}`, `LocalHost:${port}`]) {
    expect((await mgr.adminRequest('GET', '/admin/api/me', { cookie: s.cookie, host })).status, `Host ${host}`).toBe(200);
  }

  const bad: Array<string | null> = [
    `evil.example.invalid:${port}`,
    `127.0.0.1:${port === 65535 ? port - 1 : port + 1}`,
    '127.0.0.1',
    'localhost',
    `[::1]:${port}`,
    `127.0.0.1.evil.example.invalid:${port}`,
    null,
  ];
  for (const host of bad) {
    const label = `Host ${host === null ? '（没有）' : host}`;
    for (const p of ['/admin/api/me', '/admin/api/sub-accounts', '/']) {
      const res = await mgr.adminRequest('GET', p, { cookie: s.cookie, host });
      expect(res.status, `${label} GET ${p}`).toBe(421);
      expect(res.text, `${label} GET ${p}`).not.toContain(mgr.admin.username);
      expect(res.text, `${label} GET ${p}`).not.toContain(SUB_USERNAME);
    }
  }
});

test('admin-console / 校验 Host 头 / Host 不对的改数据请求不执行', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const port = mgr.app.admin.port;
  const before = mgr.store.admins.list().map((a) => a.username);

  const res = await mgr.adminRequest('POST', '/admin/api/admins', {
    cookie: s.cookie,
    host: `evil.example.invalid:${port}`,
    origin: `http://evil.example.invalid:${port}`,
    body: { username: 'deepsea-test-ops', password: 'deepsea-test-ops-pass' },
  });
  expect(res.status).toBe(421);
  expect(mgr.store.admins.list().map((a) => a.username)).toEqual(before);
});

test('admin-console / 改数据的请求校验来源 / 别的网站发来的请求', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();

  const res = await s.request('POST', '/admin/api/sub-accounts', {
    origin: 'https://evil.example.invalid',
    body: { username: SUB_USERNAME, password: 'deepsea-test-alice-pass' },
  });
  expect(res.status).toBe(403);
  expect(res.body?.error).toBe('bad_origin');
  expect(typeof res.body?.message).toBe('string');
  expect(mgr.store.subAccounts.list()).toEqual([]);
});

test('admin-console / 改数据的请求校验来源 / Origin 的各种错法都回 403 bad_origin，不执行', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const port = mgr.app.admin.port;
  const otherPort = port === 65535 ? port - 1 : port + 1;
  const before = mgr.store.admins.list().map((a) => a.username);

  const bad: Array<string | null> = [
    null,
    'null',
    'https://evil.example.invalid',
    `http://evil.example.invalid:${port}`,
    `https://127.0.0.1:${port}`,
    `http://127.0.0.1:${otherPort}`,
    'http://127.0.0.1',
    `http://localhost:${otherPort}`,
    `http://[::1]:${port}`,
  ];
  for (const origin of bad) {
    const label = `Origin ${origin === null ? '（没有）' : origin}`;
    const res = await s.request('POST', '/admin/api/admins', {
      origin,
      body: { username: 'deepsea-test-ops', password: 'deepsea-test-ops-pass' },
    });
    expect(res.status, label).toBe(403);
    expect(res.body?.error, label).toBe('bad_origin');
    // 子账号的接口还没有路由，也一样在路由之前被拒
    const sub = await s.request('POST', '/admin/api/sub-accounts', {
      origin,
      body: { username: SUB_USERNAME, password: 'deepsea-test-alice-pass' },
    });
    expect(sub.status, `${label}（sub-accounts）`).toBe(403);
  }
  expect(mgr.store.admins.list().map((a) => a.username)).toEqual(before);
  expect(mgr.store.subAccounts.list()).toEqual([]);

  // 对照：两种合格的 Origin 都能执行
  const ok1 = await s.request('POST', '/admin/api/admins', {
    origin: `http://127.0.0.1:${port}`,
    body: { username: 'deepsea-test-ops', password: 'deepsea-test-ops-pass' },
  });
  expect(ok1.status).toBe(201);
  const ok2 = await s.request('POST', '/admin/api/admins', {
    origin: `http://localhost:${port}`,
    body: { username: 'deepsea-test-ops2', password: 'deepsea-test-ops-pass' },
  });
  expect(ok2.status).toBe(201);
});

test('admin-console / 改数据的请求校验来源 / 缺自定义请求头', async () => {
  mgr = await startTestManager();
  const id = insertSubAccount(mgr);
  const s = await mgr.adminSession();

  const res = await s.request('DELETE', `/admin/api/sub-accounts/${id}`, { adminHeader: false, body: { confirmName: SUB_USERNAME } });
  expect(res.status).toBe(403);
  expect(res.body?.error).toBe('missing_header');
  expect(mgr.store.subAccounts.get(id)?.username).toBe(SUB_USERNAME);
});

test('admin-console / 改数据的请求校验来源 / 自定义请求头的值不对也回 403，不执行', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const before = mgr.store.admins.list().map((a) => a.username);

  for (const value of ['0', 'true', '']) {
    const res = await s.request('POST', '/admin/api/admins', {
      adminHeader: false,
      headers: { 'X-DeepSea-Admin': value },
      body: { username: 'deepsea-test-ops', password: 'deepsea-test-ops-pass' },
    });
    expect(res.status, `X-DeepSea-Admin: ${JSON.stringify(value)}`).toBe(403);
    expect(res.body?.error, `X-DeepSea-Admin: ${JSON.stringify(value)}`).toBe('missing_header');
  }
  // 其他改数据的方法也一样
  for (const method of ['PUT', 'DELETE']) {
    const p = method === 'PUT' ? '/admin/api/settings' : `/admin/api/admins/${mgr.store.admins.list()[0]!.id}`;
    const res = await s.request(method, p, { adminHeader: false, body: { 'audit.retentionDays': 30 } });
    expect(res.status, `${method} ${p}`).toBe(403);
  }
  expect(mgr.store.admins.list().map((a) => a.username)).toEqual(before);
  expect((await s.get('/admin/api/settings')).body?.settings?.['audit.retentionDays']).toBe(180);
});

test('admin-console / 改数据的请求校验来源 / 登录本身也要求 Origin 和自定义头', async () => {
  mgr = await startTestManager();
  const creds = { username: mgr.admin.username, password: mgr.admin.password };

  const noOrigin = await mgr.adminRequest('POST', '/admin/api/login', { origin: null, body: creds });
  expect(noOrigin.status).toBe(403);
  expect(noOrigin.body?.error).toBe('bad_origin');
  expect(setCookies(noOrigin)).toEqual([]);

  const evil = await mgr.adminRequest('POST', '/admin/api/login', { origin: 'https://evil.example.invalid', body: creds });
  expect(evil.status).toBe(403);
  expect(setCookies(evil)).toEqual([]);

  const noHeader = await mgr.adminRequest('POST', '/admin/api/login', { adminHeader: false, body: creds });
  expect(noHeader.status).toBe(403);
  expect(noHeader.body?.error).toBe('missing_header');
  expect(setCookies(noHeader)).toEqual([]);

  // 被拒的登录不建会话
  expect((mgr.store.db.prepare('SELECT COUNT(*) AS n FROM admin_sessions').get() as { n: number }).n).toBe(0);

  // 对照：两样都带就能登录
  const ok = await mgr.adminRequest('POST', '/admin/api/login', { body: creds });
  expect(ok.status).toBe(200);
});

test('admin-console / 改数据的请求校验来源 / GET 不要求 Origin 和自定义头', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const res = await s.request('GET', '/admin/api/me', { origin: null, adminHeader: false });
  expect(res.status).toBe(200);
  expect(res.body?.username).toBe(mgr.admin.username);
});

test('admin-console / 改数据的请求校验来源 / cookie 的属性', async () => {
  mgr = await startTestManager();
  const res = await mgr.adminRequest('POST', '/admin/api/login', {
    body: { username: mgr.admin.username, password: mgr.admin.password },
  });
  expect(res.status).toBe(200);

  const cookies = setCookies(res).filter((c) => c.startsWith('deepsea_admin='));
  expect(cookies).toHaveLength(1);
  const parts = cookies[0]!.split(';').map((p) => p.trim());
  const value = parts[0]!.slice('deepsea_admin='.length);
  expect(value).toMatch(/^deepsea_as_[A-Za-z0-9_-]{43}$/);
  const attrs = parts.slice(1).map((p) => p.toLowerCase());
  expect(attrs).toContain('httponly');
  expect(attrs).toContain('samesite=strict');
  expect(attrs).toContain('path=/');

  // 会话凭据不进响应体
  expect(res.text).not.toContain(value);

  // 数据库里只有 SHA-256，没有原文
  const rows = mgr.store.db.prepare('SELECT * FROM admin_sessions').all() as Array<Record<string, unknown>>;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.token_hash).toBe(hashToken(value));
  expect(JSON.stringify(rows)).not.toContain(value);

  // 这个 cookie 能用
  expect((await mgr.adminRequest('GET', '/admin/api/me', { cookie: `deepsea_admin=${value}` })).status).toBe(200);
});

test('admin-console / 改数据的请求校验来源 / 不回 CORS 头，每个响应都带安全响应头', async () => {
  mgr = await startTestManager();
  const s = await mgr.adminSession();
  const port = mgr.app.admin.port;

  const cases: Array<{ label: string; res: AdminHttpResponse; status: number }> = [
    { label: 'GET me', res: await s.request('GET', '/admin/api/me', { origin: 'https://evil.example.invalid' }), status: 200 },
    { label: '没登录', res: await mgr.adminRequest('GET', '/admin/api/me', { origin: 'https://evil.example.invalid' }), status: 401 },
    {
      label: 'Origin 不对',
      res: await s.request('POST', '/admin/api/admins', { origin: 'https://evil.example.invalid', body: {} }),
      status: 403,
    },
    { label: '没有的路径', res: await s.get('/admin/api/deepsea-test-nothing'), status: 404 },
    { label: 'Host 不对', res: await s.request('GET', '/admin/api/me', { host: `evil.example.invalid:${port}` }), status: 421 },
    {
      label: 'OPTIONS 预检',
      // 带着会话：没登录时 /admin/api/* 先回 401（会话在找路由之前查），见上面「没登录」
      res: await s.request('OPTIONS', '/admin/api/admins', {
        origin: 'https://evil.example.invalid',
        headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-deepsea-admin' },
      }),
      // 路径对、方法不对（OPTIONS 不是改数据的方法，不查 Origin）
      status: 405,
    },
    {
      label: 'OPTIONS 预检（没登录）',
      res: await mgr.adminRequest('OPTIONS', '/admin/api/admins', {
        origin: 'https://evil.example.invalid',
        headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-deepsea-admin' },
      }),
      status: 401,
    },
  ];
  for (const c of cases) {
    expect(c.res.status, c.label).toBe(c.status);
    expectNoCors(c.res, c.label);
    expectSecurityHeaders(c.res, c.label);
  }
});
