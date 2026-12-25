// 集成测试：使用端入口上的 /client/api/* 的通用规则（p2-manager 任务 6.5，design.md 决策 6）。
// 直接起 http 服务器挂 createClientApi（TLS 由场景测试覆盖），服务用假的密码哈希。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { CLIENT_API_PREFIX, createClientApi, MAX_CLIENT_BODY_BYTES } from '../src/accounts/client-api.ts';
import { SubAccountService } from '../src/accounts/sub-accounts.ts';
import { LoginThrottle, ScryptGate } from '../src/accounts/throttle.ts';
import { TicketTable } from '../src/accounts/tickets.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

let server: http.Server | undefined;
let store: Store | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s !== undefined) {
    await new Promise<void>((r) => {
      s.close(() => r());
      s.closeAllConnections();
    });
  }
  store?.close();
  store = undefined;
});

async function start(): Promise<{ port: number; svc: SubAccountService; logs: string[] }> {
  store = openStore(path.join(makeTempDir('client-api'), 'deepsea.db'));
  const clock = createFakeClock();
  const logs: string[] = [];
  const logger = createLogger((l) => logs.push(l));
  const svc = new SubAccountService({
    store,
    clock,
    logger,
    throttle: new LoginThrottle(clock),
    gate: new ScryptGate(),
    tickets: new TicketTable(clock),
    passwords: { hash: async (p) => `fake:${p}`, verify: async (s, p) => s === `fake:${p}` },
  });
  const api = createClientApi({ accounts: svc, logger });
  server = http.createServer((req, res) => api(req, res));
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, svc, logs };
}

function request(
  port: number,
  method: string,
  p: string,
  opts: { body?: string | Buffer; type?: string | null; auth?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    const type = opts.type === undefined ? 'application/json' : opts.type;
    if (type !== null) headers['content-type'] = type;
    if (opts.auth !== undefined) headers.authorization = opts.auth;
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

const login = `${CLIENT_API_PREFIX}login`;

/**
 * 不带 Content-Length、分块发送 total 个字节的请求体，收到响应就不再写（第 1 轮审查 A5）。
 * 收到响应前连接就断了时 reject；读完响应后还要等服务器关掉连接才 resolve。
 */
function chunkedRequest(
  port: number,
  p: string,
  headers: Record<string, string>,
  total: number,
  chunk = 16 * 1024,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers, agent: false }, (res) => {
      answered = true;
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      const ended = new Promise<void>((r) => res.on('end', r));
      const closed = new Promise<void>((r) => (res.socket.destroyed ? r() : res.socket.once('close', () => r())));
      void Promise.all([ended, closed]).then(() =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
      );
      res.on('error', reject);
    });
    // 收到响应以后服务器关掉连接，后面的写入报错是预期的
    req.on('error', (e) => {
      if (!answered) reject(e);
    });
    let sent = 0;
    const pump = (): void => {
      while (!answered && sent < total) {
        const n = Math.min(chunk, total - sent);
        sent += n;
        if (!req.write(Buffer.alloc(n, 0x20))) {
          req.once('drain', pump);
          return;
        }
      }
      if (!answered) req.end();
    };
    pump();
  });
}

test('不认识的路径 404，方法不对 405，Content-Type 不对 415，都带 no-store', async () => {
  const { port } = await start();
  const cases: Array<[number, string, Awaited<ReturnType<typeof request>>]> = [
    [404, 'not_found', await request(port, 'POST', `${CLIENT_API_PREFIX}deepsea-test-nothing`, { body: '{}' })],
    [404, 'not_found', await request(port, 'POST', `${CLIENT_API_PREFIX}login/x`, { body: '{}' })],
    [405, 'method_not_allowed', await request(port, 'GET', login)],
    [405, 'method_not_allowed', await request(port, 'PUT', login, { body: '{}' })],
    [415, 'unsupported_media_type', await request(port, 'POST', login, { body: '{}', type: 'text/plain' })],
    [415, 'unsupported_media_type', await request(port, 'POST', login, { body: '{}', type: null })],
    [415, 'unsupported_media_type', await request(port, 'POST', login, { body: '{}', type: 'application/json-patch+json' })],
  ];
  for (const [status, error, res] of cases) {
    expect(res.status, error).toBe(status);
    expect(JSON.parse(res.text), error).toEqual({ error });
    expect(res.headers['cache-control'], error).toBe('no-store');
  }
  // 带 charset 的 application/json 可以
  const ok = await request(port, 'POST', login, { body: '{"username":"x","password":"y"}', type: 'Application/JSON; charset=utf-8' });
  expect(ok.status).toBe(401);
});

test(`不带 Content-Length 分块发送超过 ${MAX_CLIENT_BODY_BYTES} 字节的请求体：收到 413 too_large，连接随后关闭（第 1 轮审查 A5）`, async () => {
  const { port } = await start();
  // 超出上限后客户端还要发很多：服务器直接关连接时，后面的数据让内核回 RST，客户端读不到 413
  const res = await chunkedRequest(port, login, { 'content-type': 'application/json' }, MAX_CLIENT_BODY_BYTES * 64, 1024);
  expect(res.status).toBe(413);
  expect(JSON.parse(res.text)).toEqual({ error: 'too_large' });
  expect(res.headers.connection).toBe('close');
});

test('Content-Length 超限、客户端照样往下发请求体：收到 413 too_large（第 1 轮审查 A5）', async () => {
  const { port } = await start();
  const total = MAX_CLIENT_BODY_BYTES * 64;
  const res = await chunkedRequest(port, login, { 'content-type': 'application/json', 'content-length': String(total) }, total, 1024);
  expect(res.status).toBe(413);
  expect(JSON.parse(res.text)).toEqual({ error: 'too_large' });
});

test(`请求体超过 ${MAX_CLIENT_BODY_BYTES} 字节 413；坏 JSON、不是对象、字段类型不对 400`, async () => {
  const { port } = await start();
  const big = Buffer.alloc(MAX_CLIENT_BODY_BYTES + 1, 0x20);
  const tooLarge = await request(port, 'POST', login, { body: big });
  expect(tooLarge.status).toBe(413);
  expect(JSON.parse(tooLarge.text)).toEqual({ error: 'too_large' });
  for (const body of ['{', '[]', '"x"', 'null', '', '{"username":1,"password":"p"}', '{"username":"a","password":"p","clientVersion":3}']) {
    const res = await request(port, 'POST', login, { body });
    expect(res.status, body).toBe(400);
    expect(JSON.parse(res.text), body).toEqual({ error: 'bad_request' });
  }
  for (const body of ['{', '{"oldPassword":"a"}']) {
    const res = await request(port, 'POST', `${CLIENT_API_PREFIX}password`, { body, auth: `Bearer deepsea_rt_${'a'.repeat(43)}` });
    expect(res.status, body).toBe(400);
  }
  // ticket、logout 的请求体可以为空，坏 JSON 仍是 400
  expect((await request(port, 'POST', `${CLIENT_API_PREFIX}ticket`, { body: '' })).status).toBe(401);
  expect((await request(port, 'POST', `${CLIENT_API_PREFIX}ticket`, { body: '{' })).status).toBe(400);
});

test('Bearer 缺失、方案不对、为空都回 401 bad_credentials', async () => {
  const { port } = await start();
  for (const auth of [undefined, 'Basic deepsea_rt_x', 'Bearer', 'Bearer ', `bearer deepsea_rt_${'a'.repeat(43)}`]) {
    for (const name of ['ticket', 'logout']) {
      const res = await request(port, 'POST', `${CLIENT_API_PREFIX}${name}`, { body: '{}', ...(auth !== undefined ? { auth } : {}) });
      expect(res.status, `${name} ${auth}`).toBe(401);
      expect(JSON.parse(res.text), `${name} ${auth}`).toEqual({ error: 'bad_credentials' });
    }
  }
});

test('处理时抛异常回 500 internal，日志只记异常类型名', async () => {
  const { port, svc, logs } = await start();
  svc.login = () => {
    const e = new Error('deepsea-test-secret-in-message');
    e.name = 'DeepSeaTestBoom';
    throw e;
  };
  const res = await request(port, 'POST', login, { body: '{"username":"a","password":"p"}' });
  expect(res.status).toBe(500);
  expect(JSON.parse(res.text)).toEqual({ error: 'internal' });
  expect(logs.join('\n')).toContain('DeepSeaTestBoom');
  expect(logs.join('\n')).not.toContain('deepsea-test-secret-in-message');
});
