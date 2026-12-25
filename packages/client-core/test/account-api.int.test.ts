// 集成测试：子账号 API 的客户端（p2-manager 任务 6.5，design.md 决策 16）。
// 证书校验：用别的 CA 签的证书、主机名不对的证书都连不上，而且一个字节都不发（密码、凭据不出去）。
// 响应不是约定的样子时抛 bad_response。
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';
import { startBadTlsServer } from '../../test-kit/src/index.ts';
import { accountApiBase, AccountApiError, changePassword, login, logout, ticket } from '../src/account-api.ts';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

/** 起一个由自己的 CA 签发、主机名 localhost 的 HTTPS 服务器，每个请求按 reply 回。 */
async function startServer(reply: (req: IncomingMessage, body: string) => { status: number; body?: string }): Promise<{ base: string; ca: string; seen: Array<{ url: string; auth?: string; body: string }> }> {
  const ca = await generateCa({ commonName: 'DeepSea Test Account CA' });
  const cert = await issueServerCert(ca, ['localhost']);
  const seen: Array<{ url: string; auth?: string; body: string }> = [];
  const server = https.createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ url: req.url ?? '', ...(req.headers.authorization !== undefined ? { auth: req.headers.authorization } : {}), body });
      const r = reply(req, body);
      res.writeHead(r.status, r.body === undefined ? {} : { 'content-type': 'application/json' });
      res.end(r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  closers.push(
    () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections();
      }),
  );
  return { base: `https://localhost:${(server.address() as AddressInfo).port}/client/api/`, ca: ca.certPem, seen };
}

describe('accountApiBase', () => {
  test('wss://h:p/client → https://h:p/client/api/', () => {
    expect(accountApiBase('wss://deepsea.example.invalid:8444/client')).toBe('https://deepsea.example.invalid:8444/client/api/');
    expect(accountApiBase('wss://127.0.0.1:1/client')).toBe('https://127.0.0.1:1/client/api/');
  });

  test('不是 wss:// 或路径不是 /client 时抛错', () => {
    for (const u of ['ws://h:1/client', 'https://h:1/client', 'wss://h:1/', 'wss://h:1/client/x']) expect(() => accountApiBase(u), u).toThrow();
  });
});

describe('证书校验', () => {
  for (const kind of ['untrusted', 'wrong-host'] as const) {
    test(`证书${kind === 'untrusted' ? '由别的 CA 签发' : '主机名不对'}：抛 tls，一个字节都不发`, async () => {
      const bad = await startBadTlsServer(kind);
      closers.push(() => bad.close());
      const ep = { base: `https://localhost:${bad.port}/client/api/`, ca: bad.trustedCa };
      const err = await login(ep, { username: 'alice', password: 'deepsea-test-pass-1' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AccountApiError);
      expect((err as AccountApiError).kind).toBe('tls');
      expect(String((err as Error).message)).not.toContain('deepsea-test-pass-1');
      await expect(ticket(ep, `deepsea_rt_${'a'.repeat(43)}`)).rejects.toMatchObject({ kind: 'tls' });
      expect(bad.received()).toBe('');
    });
  }

  test('ca 不是 PEM 证书时抛错，不连接', async () => {
    await expect(login({ base: 'https://localhost:1/client/api/', ca: '' }, { username: 'a', password: 'b' })).rejects.toThrow(/PEM/);
  });

  test('连不上抛 network', async () => {
    const ca = await generateCa({ commonName: 'DeepSea Test Unused CA' });
    // 起一个服务器拿到端口再关掉，这个端口上没人监听
    const s = https.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    await expect(login({ base: `https://localhost:${port}/client/api/`, ca: ca.certPem }, { username: 'a', password: 'b' })).rejects.toMatchObject({
      kind: 'network',
    });
  });
});

describe('请求和响应', () => {
  test('四个接口的路径、Bearer 和请求体；成功和失败的结果', async () => {
    const srv = await startServer((req) => {
      switch (req.url) {
        case '/client/api/login':
          return { status: 423, body: JSON.stringify({ error: 'locked', retryAfterSec: 30 }) };
        case '/client/api/ticket':
          return { status: 200, body: JSON.stringify({ ticket: 'deepsea_tk_x', expiresInMs: 60000, vm: { name: 'vm-a' } }) };
        case '/client/api/logout':
          return { status: 204 };
        default:
          return { status: 200, body: JSON.stringify({ refreshToken: 'deepsea_rt_new', expiresAt: '2027-01-23T00:00:00.000Z' }) };
      }
    });
    const ep = { base: srv.base, ca: srv.ca };
    expect(await login(ep, { username: 'alice', password: 'p', clientVersion: '1.2.3' })).toEqual({
      ok: false,
      status: 423,
      error: 'locked',
      retryAfterSec: 30,
    });
    expect(await ticket(ep, 'deepsea_rt_a')).toEqual({ ok: true, ticket: 'deepsea_tk_x', expiresInMs: 60000, vm: { name: 'vm-a' } });
    expect(await logout(ep, 'deepsea_rt_a')).toEqual({ ok: true });
    expect(await changePassword(ep, 'deepsea_rt_a', { oldPassword: 'o', newPassword: 'n' })).toEqual({
      ok: true,
      refreshToken: 'deepsea_rt_new',
      expiresAt: '2027-01-23T00:00:00.000Z',
    });
    expect(srv.seen).toEqual([
      { url: '/client/api/login', body: JSON.stringify({ username: 'alice', password: 'p', clientVersion: '1.2.3' }) },
      { url: '/client/api/ticket', auth: 'Bearer deepsea_rt_a', body: '{}' },
      { url: '/client/api/logout', auth: 'Bearer deepsea_rt_a', body: '{}' },
      { url: '/client/api/password', auth: 'Bearer deepsea_rt_a', body: JSON.stringify({ oldPassword: 'o', newPassword: 'n' }) },
    ]);
  });

  test('响应不是约定的样子时抛 bad_response', async () => {
    let next: { status: number; body?: string } = { status: 200 };
    const srv = await startServer(() => next);
    const ep = { base: srv.base, ca: srv.ca };
    for (const r of [
      { status: 200, body: 'not json' },
      { status: 200, body: JSON.stringify({ refreshToken: 1 }) },
      { status: 401, body: JSON.stringify({ nope: true }) },
      { status: 500 },
    ]) {
      next = r;
      await expect(login(ep, { username: 'a', password: 'b' }), JSON.stringify(r)).rejects.toMatchObject({ kind: 'bad_response' });
    }
    next = { status: 200, body: JSON.stringify({ ticket: 't', expiresInMs: 1, vm: { name: 2 } }) };
    await expect(ticket(ep, 'deepsea_rt_a')).rejects.toMatchObject({ kind: 'bad_response' });
  });

  test('超过期限没有响应抛 network', async () => {
    const ca = await generateCa({ commonName: 'DeepSea Test Slow CA' });
    const cert = await issueServerCert(ca, ['localhost']);
    // 收下请求但一直不回
    const server = https.createServer({ cert: cert.certPem, key: cert.keyPem }, () => {});
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          server.close(() => r());
          server.closeAllConnections();
        }),
    );
    const ep = { base: `https://localhost:${(server.address() as AddressInfo).port}/client/api/`, ca: ca.certPem, timeoutMs: 200 };
    await expect(login(ep, { username: 'a', password: 'b' })).rejects.toMatchObject({ kind: 'network' });
  });
});
