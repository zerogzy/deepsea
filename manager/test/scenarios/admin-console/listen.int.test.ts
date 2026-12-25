// 场景测试：admin-console / 后台只监听本机
// 依据：openspec/changes/p2-manager/specs/admin-console/spec.md「后台只监听本机」，design.md 决策 2（三个入口，
// 不在表里的路径一律回 404）、决策 7，tasks.md 4.1 的安全项（后台只监听 127.0.0.1；两个 HTTPS 入口上请求后台路径回 404）。
//
// "设置里改后台的地址"要经后台的设置接口改，在 settings.int.test.ts。"两个 HTTPS 入口上没有后台的路径"是第 5 组按决策 2
// 先测的；"在使用端入口上访问后台路径"是规格的正式场景（第 6 组加，tasks.md 6.3），另加对照：同一入口上 /client/api/login 能用。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { afterEach, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';

/** 一次本机回环请求或连接最多等多久。 */
const REQUEST_DEADLINE_MS = 2_000;

let mgr: TestManager | undefined;
afterEach(async () => {
  await mgr?.stop();
  mgr = undefined;
});

/** 本机一个非回环的 IPv4 地址（没有时返回 undefined）。 */
function nonLoopbackIpv4(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return undefined;
}

/** TCP 连 host:port，返回 'connected' 或错误码。 */
function tcpConnect(host: string, port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (r: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish('timeout'), REQUEST_DEADLINE_MS);
    socket.once('connect', () => finish('connected'));
    socket.once('error', (err) => finish((err as NodeJS.ErrnoException).code ?? err.message));
  });
}

/** 发一个请求，返回状态码。 */
function request(send: (cb: (res: http.IncomingMessage) => void) => http.ClientRequest): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = send((res) => {
      res.resume();
      clearTimeout(timer);
      resolve(res.statusCode ?? 0);
    });
    const timer = setTimeout(() => req.destroy(new Error('请求超时')), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

function httpGet(url: string): Promise<number> {
  return request((cb) => http.get(url, { agent: false }, cb));
}

/** HTTPS GET 127.0.0.1:<port><path>，只信任给定的 CA，按 servername 校验主机名。 */
function httpsGet(port: number, servername: string, ca: string, urlPath: string): Promise<number> {
  return request((cb) => https.request({ host: '127.0.0.1', port, servername, ca, path: urlPath, method: 'GET', agent: false }, cb));
}

/** 断言后台只在 127.0.0.1 上：adminUrl 能得到 HTTP 响应，本机非回环地址上同一端口连不上。 */
async function expectAdminLoopbackOnly(m: TestManager): Promise<void> {
  expect(m.app.admin.host).toBe('127.0.0.1');
  expect(m.adminUrl).toBe(`http://127.0.0.1:${m.app.admin.port}`);
  const status = await httpGet(`${m.adminUrl}/`);
  expect(status).toBeGreaterThanOrEqual(100);
  const lan = nonLoopbackIpv4();
  if (lan !== undefined) expect(await tcpConnect(lan, m.app.admin.port)).not.toBe('connected');
}

test('admin-console / 后台只监听本机 / 后台的监听地址', async () => {
  mgr = await startTestManager();
  await expectAdminLoopbackOnly(mgr);
});

test('admin-console / 后台只监听本机 / 后台的监听地址（设置里的 admin.host 被手改成 0.0.0.0 也只监听 127.0.0.1）', async () => {
  // 加的反例：绕过设置接口直接改库里的 admin.host（库被手改），重启后仍只在 127.0.0.1 上
  mgr = await startTestManager();
  mgr.store.settings.setMany({ 'admin.host': '0.0.0.0' });
  expect(mgr.store.settings.all()['admin.host']).toBe('0.0.0.0');
  await mgr.restart();
  await expectAdminLoopbackOnly(mgr);
});

test('admin-console / 后台只监听本机 / 两个 HTTPS 入口上没有后台的路径', async () => {
  mgr = await startTestManager();
  const entries = [
    { name: '中转端入口', port: mgr.app.agentEntry.port, servername: 'deepsea-manager' },
    { name: '使用端入口', port: mgr.app.clientEntry.port, servername: 'localhost' },
  ];
  for (const e of entries) {
    for (const p of ['/admin/api/sub-accounts', '/']) {
      expect(await httpsGet(e.port, e.servername, mgr.ca, p), `${e.name} GET ${p}`).toBe(404);
    }
  }
});

/** 向使用端入口发一个 HTTPS 请求（连 localhost，只信任给定的 CA），返回状态码和响应体。 */
function clientEntryRequest(
  m: TestManager,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; text: string }> {
  const payload = body === undefined ? undefined : Buffer.from(body, 'utf8');
  const all = payload === undefined ? headers : { ...headers, 'content-type': 'application/json', 'content-length': String(payload.length) };
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: 'localhost', port: m.app.clientEntry.port, servername: 'localhost', ca: m.ca, method, path: urlPath, headers: all, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    const timer = setTimeout(() => req.destroy(new Error('请求超时')), REQUEST_DEADLINE_MS);
    req.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(payload);
  });
}

test('admin-console / 后台只监听本机 / 在使用端入口上访问后台路径', async () => {
  mgr = await startTestManager();
  const res = await clientEntryRequest(mgr, 'GET', '/admin/api/sub-accounts');
  expect(res.status).toBe(404);

  // 带着有效的后台会话 cookie 和后台要求的请求头也一样回 404，响应里没有子账号的信息
  const s = await mgr.adminSession();
  const withCookie = await clientEntryRequest(mgr, 'GET', '/admin/api/sub-accounts', {
    cookie: s.cookie,
    'x-deepsea-admin': '1',
    origin: mgr.adminUrl,
  });
  expect(withCookie.status).toBe(404);
  expect(withCookie.text).not.toContain('subAccounts');
});

test('admin-console / 后台只监听本机 / 在使用端入口上访问后台路径（对照：同一入口上 /client/api/login 能用）', async () => {
  mgr = await startTestManager();
  const password = 'deepsea-test-pass-1';
  await mgr.createSubAccount('alice', password);
  const res = await clientEntryRequest(mgr, 'POST', '/client/api/login', {}, JSON.stringify({ username: 'alice', password }));
  expect(res.status).toBe(200);
  expect(JSON.parse(res.text).refreshToken).toMatch(/^deepsea_rt_[A-Za-z0-9_-]{43}$/);
});
