// client-core 的取票据函数和管理端关闭码（p2-manager tasks.md 17.2，design.md 决策 16）。
// 连一个测试自己写的假管理端（真实 WSS、测试 CA），由测试控制握手回什么、什么时候以什么关闭码断开。
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { generateCa, issueServerCert } from '../../../manager/src/tls.ts';
import { ClientError, TokenError, createClient } from '../src/client.ts';
import type { ClientStatus, DeepSeaClient } from '../src/client.ts';

/** 假的连接票据（形如 deepsea_tk_ 但不是真的）。 */
const ticket = (n: number): string => `fake-ticket-${String(n).padStart(4, '0')}`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs = 5000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

interface Server {
  port: number;
  ca: string;
  /** 每次握手请求（含被拒的）。 */
  handshakes: IncomingMessage[];
  /** 已升级的连接，按顺序。 */
  conns: WebSocket[];
  /** 握手时回的状态码；undefined 表示升级。 */
  reject: number | undefined;
  last(): WebSocket;
}

async function startServer(): Promise<Server> {
  const ca = await generateCa({ commonName: 'DeepSea Test CA' });
  const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);
  const httpsServer = https.createServer({ cert: cert.certPem, key: cert.keyPem });
  const wss = new WebSocketServer({ noServer: true });
  const s: Server = { port: 0, ca: ca.certPem, handshakes: [], conns: [], reject: undefined, last: () => s.conns.at(-1)! };
  httpsServer.on('upgrade', (req, socket, head) => {
    s.handshakes.push(req);
    if (s.reject !== undefined) {
      socket.end(`HTTP/1.1 ${s.reject} Rejected\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      s.conns.push(ws);
    });
  });
  await new Promise<void>((r) => httpsServer.listen(0, '127.0.0.1', r));
  s.port = (httpsServer.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    httpsServer.closeAllConnections();
    await new Promise<void>((r) => httpsServer.close(() => r()));
  });
  return s;
}

/** 取票据的函数的替身：按 script 依次给结果（用完后重复最后一个），记下调用次数。 */
interface TokenFn {
  fn: () => Promise<string>;
  calls: number;
}

function tokenFn(script: Array<string | Error>): TokenFn {
  const t: TokenFn = {
    calls: 0,
    fn: async () => {
      const r = script[Math.min(t.calls, script.length - 1)]!;
      t.calls++;
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return t;
}

/** 按顺序给出每次的票据：第 n 次（从 1 起）回 ticket(n)。 */
function countingTokenFn(): TokenFn {
  const t: TokenFn = {
    calls: 0,
    fn: async () => ticket(++t.calls),
  };
  return t;
}

function client(s: Server, token: () => Promise<string>, backoff = { initialMs: 20, maxMs: 50, jitter: 0 }): { c: DeepSeaClient; statuses: ClientStatus[] } {
  const c = createClient({ url: `wss://localhost:${s.port}/client`, ca: s.ca, token, backoff });
  const statuses: ClientStatus[] = [];
  c.onStatus((st) => statuses.push(st));
  cleanups.push(() => c.close());
  return { c, statuses };
}

/** 退避很长的设置：测"立即重连"时，如果走了退避，期限内连不上。 */
const LONG_BACKOFF = { initialMs: 60_000, maxMs: 60_000, jitter: 0 };

describe('每次连接前取一次票据', () => {
  test('第一次连接前调一次，握手带它返回的票据；断开重连时再调一次，用新的票据', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c } = client(s, t.fn);
    await c.waitConnected(5000);
    expect(t.calls).toBe(1);
    expect(s.handshakes[0]!.headers.authorization).toBe(`Bearer ${ticket(1)}`);

    s.last().terminate();
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect');
    expect(t.calls).toBe(2);
    expect(s.handshakes[1]!.headers.authorization).toBe(`Bearer ${ticket(2)}`);
  });

  test('握手被拒后照常重连时（如 429），每次握手前都重新取票据', async () => {
    const s = await startServer();
    s.reject = 429;
    const t = countingTokenFn();
    const { c } = client(s, t.fn);
    await waitUntil(() => s.handshakes.length >= 3, 5000, 'retries after 429');
    s.reject = undefined;
    await c.waitConnected(5000);
    // 每次握手各用一张新票据，没有重复用旧的
    const auths = s.handshakes.map((h) => h.headers.authorization);
    expect(new Set(auths).size).toBe(auths.length);
    expect(auths.at(-1)).toBe(`Bearer ${ticket(t.calls)}`);
  });

  test('close() 时取票据的函数还没返回：返回后不再连接', async () => {
    const s = await startServer();
    let release!: (v: string) => void;
    const pending = new Promise<string>((r) => {
      release = r;
    });
    let calls = 0;
    const { c } = client(s, () => {
      calls++;
      return pending;
    });
    await waitUntil(() => calls === 1, 2000, 'token fn called');
    await c.close();
    release(ticket(1));
    await sleep(200);
    expect(s.handshakes).toEqual([]);
  });
});

describe('取票据失败', () => {
  test('TokenError network：按连接失败处理，照常退避重连，不发 token_unavailable；之后取到了就连上', async () => {
    const s = await startServer();
    const t = tokenFn([new TokenError('network'), new TokenError('network'), ticket(1)]);
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    expect(t.calls).toBe(3);
    expect(statuses.filter((x) => x.type === 'reconnect_scheduled')).toHaveLength(2);
    expect(statuses.some((x) => x.type === 'token_unavailable')).toBe(false);
    // 取票据失败的那两次没有发出握手
    expect(s.handshakes).toHaveLength(1);
    expect(s.handshakes[0]!.headers.authorization).toBe(`Bearer ${ticket(1)}`);
  });

  test('不是 TokenError 的失败也按 network 处理，照常重连', async () => {
    const s = await startServer();
    const t = tokenFn([new Error('boom'), ticket(1)]);
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    expect(t.calls).toBe(2);
    expect(statuses.some((x) => x.type === 'token_unavailable')).toBe(false);
  });

  for (const reason of ['auth', 'no_vm'] as const) {
    test(`TokenError ${reason}：停止重连，发出 token_unavailable（reason ${reason}），waitConnected 失败`, async () => {
      const s = await startServer();
      const t = tokenFn([new TokenError(reason)]);
      const { c, statuses } = client(s, t.fn);
      await expect(c.waitConnected(2000)).rejects.toMatchObject({ kind: 'token_unavailable' });
      expect(statuses).toContainEqual({ type: 'token_unavailable', reason });
      await sleep(200); // 退避是 20 ms，重连的话这段时间里会再调好几次
      expect(t.calls).toBe(1);
      expect(s.handshakes).toEqual([]);
      expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(false);
      await expect(c.call('session.list', {})).rejects.toMatchObject({ kind: 'closed' });
    });
  }

  test('连上之后断开，重连时取票据回 no_vm：停止，发出 token_unavailable', async () => {
    const s = await startServer();
    const t = tokenFn([ticket(1), new TokenError('no_vm')]);
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    s.last().terminate();
    await waitUntil(() => statuses.some((x) => x.type === 'token_unavailable'), 5000, 'token_unavailable');
    expect(statuses.find((x) => x.type === 'token_unavailable')).toEqual({ type: 'token_unavailable', reason: 'no_vm' });
    await sleep(200);
    expect(t.calls).toBe(2);
    expect(s.handshakes).toHaveLength(1);
  });
});

describe('握手回 409', () => {
  test('停止重连，发出 token_unavailable（reason no_vm）', async () => {
    const s = await startServer();
    s.reject = 409;
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn);
    await expect(c.waitConnected(2000)).rejects.toMatchObject({ kind: 'token_unavailable' });
    expect(statuses).toContainEqual({ type: 'token_unavailable', reason: 'no_vm' });
    expect(statuses.some((x) => x.type === 'auth_failed')).toBe(false);
    await sleep(200);
    expect(s.handshakes).toHaveLength(1);
    expect(t.calls).toBe(1);
  });

  test('字符串 token 时握手回 409 同样停止', async () => {
    const s = await startServer();
    s.reject = 409;
    const c = createClient({ url: `wss://localhost:${s.port}/client`, ca: s.ca, token: ticket(9), backoff: { initialMs: 20, maxMs: 50, jitter: 0 } });
    cleanups.push(() => c.close());
    const statuses: ClientStatus[] = [];
    c.onStatus((st) => statuses.push(st));
    await expect(c.waitConnected(2000)).rejects.toMatchObject({ kind: 'token_unavailable' });
    expect(statuses).toContainEqual({ type: 'token_unavailable', reason: 'no_vm' });
    await sleep(200);
    expect(s.handshakes).toHaveLength(1);
  });
});

describe('管理端的关闭码', () => {
  test('4001：先发 closed_by_manager 再发 disconnected，停止重连；之后的调用以 closed 失败', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    s.last().close(4001, 'account disabled');
    await waitUntil(() => statuses.some((x) => x.type === 'disconnected'), 5000, 'disconnected');
    const iClosed = statuses.findIndex((x) => x.type === 'closed_by_manager');
    const iDisc = statuses.findIndex((x) => x.type === 'disconnected');
    expect(statuses[iClosed]).toEqual({ type: 'closed_by_manager', code: 4001 });
    expect(iClosed).toBeGreaterThanOrEqual(0);
    expect(iClosed).toBeLessThan(iDisc);
    await sleep(200);
    expect(s.handshakes).toHaveLength(1);
    expect(t.calls).toBe(1);
    expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(false);
    await expect(c.call('session.list', {})).rejects.toMatchObject({ kind: 'closed' });
    await expect(c.waitConnected(500)).rejects.toMatchObject({ kind: 'closed_by_manager' });
  });

  for (const code of [4002, 4003] as const) {
    test(`${code}：发 closed_by_manager，然后立即重连一次（不等退避），重连前重新取票据`, async () => {
      const s = await startServer();
      const t = countingTokenFn();
      const { c, statuses } = client(s, t.fn, LONG_BACKOFF);
      await c.waitConnected(5000);
      s.last().close(code, 'by manager');
      // 退避是 60 秒；2 秒内连上说明没有等退避
      await waitUntil(() => s.conns.length === 2 && c.connected, 2000, 'immediate reconnect');
      expect(statuses).toContainEqual({ type: 'closed_by_manager', code });
      expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(false);
      expect(t.calls).toBe(2);
      expect(s.handshakes[1]!.headers.authorization).toBe(`Bearer ${ticket(2)}`);
      const iClosed = statuses.findIndex((x) => x.type === 'closed_by_manager');
      const iDisc = statuses.findIndex((x) => x.type === 'disconnected');
      expect(iClosed).toBeLessThan(iDisc);
    });
  }

  test('4002 后立即重连时取票据回 no_vm：发出 token_unavailable，停止', async () => {
    const s = await startServer();
    const t = tokenFn([ticket(1), new TokenError('no_vm')]);
    const { c, statuses } = client(s, t.fn, LONG_BACKOFF);
    await c.waitConnected(5000);
    s.last().close(4002, 'vm reclaimed');
    await waitUntil(() => statuses.some((x) => x.type === 'token_unavailable'), 2000, 'token_unavailable');
    expect(statuses).toContainEqual({ type: 'closed_by_manager', code: 4002 });
    expect(statuses.find((x) => x.type === 'token_unavailable')).toEqual({ type: 'token_unavailable', reason: 'no_vm' });
    expect(t.calls).toBe(2);
    expect(s.handshakes).toHaveLength(1);
  });

  test('4003 后立即重连那一次失败（握手回 503）：之后按退避重连', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    s.reject = 503;
    s.last().close(4003, 'password changed');
    await waitUntil(() => statuses.some((x) => x.type === 'reconnect_scheduled'), 5000, 'backoff after the immediate retry');
    // 第一次重连是立即的（握手第 2 次在任何 reconnect_scheduled 之前）；失败后才进入退避
    expect(s.handshakes.length).toBeGreaterThanOrEqual(2);
    s.reject = undefined;
    await waitUntil(() => c.connected && s.conns.length === 2, 5000, 'reconnect after backoff');
  });

  // 第 1 轮审查 C10：立即重连建立的连接又被 4002、4003 关掉时不再立即重连，否则管理端一直这样关就是无间隔的重连循环
  test('立即重连建立的连接又被 4002 关闭：这次按退避，不再立即重连', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn, LONG_BACKOFF);
    await c.waitConnected(5000);
    s.last().close(4002, 'vm reclaimed');
    await waitUntil(() => s.conns.length === 2 && c.connected, 2000, 'immediate reconnect');
    expect(statuses.some((x) => x.type === 'reconnect_scheduled')).toBe(false);
    s.last().close(4002, 'vm reclaimed');
    await waitUntil(() => statuses.some((x) => x.type === 'reconnect_scheduled'), 2000, 'backoff after the second 4002');
    await sleep(300);
    // 退避是 60 秒：期间没有第三次握手
    expect(s.handshakes).toHaveLength(2);
    expect(statuses.filter((x) => x.type === 'closed_by_manager')).toHaveLength(2);
  });

  test('按退避重连建立的连接被 4003 关闭：照常立即重连一次', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    s.last().close(4003, 'password changed');
    await waitUntil(() => s.conns.length === 2 && c.connected, 2000, 'immediate reconnect');
    s.last().close(4003, 'password changed');
    // 第二次走退避（20 毫秒）
    await waitUntil(() => s.conns.length === 3 && c.connected, 2000, 'reconnect after backoff');
    expect(statuses.filter((x) => x.type === 'reconnect_scheduled')).toHaveLength(1);
    s.last().close(4003, 'password changed');
    await waitUntil(() => s.conns.length === 4 && c.connected, 2000, 'immediate reconnect again');
    expect(statuses.filter((x) => x.type === 'reconnect_scheduled')).toHaveLength(1);
  });

  test('别的关闭码（4004、1011）不发 closed_by_manager，按退避重连', async () => {
    const s = await startServer();
    const t = countingTokenFn();
    const { c, statuses } = client(s, t.fn);
    await c.waitConnected(5000);
    s.last().close(4004, 'heartbeat');
    await waitUntil(() => s.conns.length === 2 && c.connected, 5000, 'reconnect after 4004');
    s.last().close(1011, 'internal');
    await waitUntil(() => s.conns.length === 3 && c.connected, 5000, 'reconnect after 1011');
    expect(statuses.some((x) => x.type === 'closed_by_manager')).toBe(false);
    expect(statuses.filter((x) => x.type === 'reconnect_scheduled')).toHaveLength(2);
  });

  test('字符串 token 时 4002 也立即重连一次（用同一个 token）', async () => {
    const s = await startServer();
    const c = createClient({ url: `wss://localhost:${s.port}/client`, ca: s.ca, token: ticket(7), backoff: LONG_BACKOFF });
    cleanups.push(() => c.close());
    const statuses: ClientStatus[] = [];
    c.onStatus((st) => statuses.push(st));
    await c.waitConnected(5000);
    s.last().close(4002, 'vm reclaimed');
    await waitUntil(() => s.conns.length === 2 && c.connected, 2000, 'immediate reconnect');
    expect(statuses).toContainEqual({ type: 'closed_by_manager', code: 4002 });
    expect(s.handshakes[1]!.headers.authorization).toBe(`Bearer ${ticket(7)}`);
  });
});

describe('错误信息里不带票据', () => {
  test('ClientError、TokenError 的 message 是种类，不含票据', async () => {
    const s = await startServer();
    const t = tokenFn([new TokenError('auth')]);
    const { c } = client(s, t.fn);
    const err = await c.waitConnected(2000).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClientError);
    expect(String((err as Error).message)).not.toContain('fake-ticket');
    expect(new TokenError('network').message).toBe('network');
  });
});
