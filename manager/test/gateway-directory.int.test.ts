// 网关接 Directory 后的握手和按身份限速（p2-manager design.md 决策 5），场景测试之外的补充：
// - 握手的检查顺序：路径（404）→ 有没有 Bearer（401）→ authenticate*（401 或 409）→ 这个身份的连接数（429）→ 升级；
// - 被 429 拒绝时票据已经交给 authenticateClient 用掉了；
// - 同一身份的令牌桶按引用计数共用，最后一条连接断开时删掉（之后再连是满的桶）；
// - setClientLimits 把已有的积累量截到新上限；
// - entries：每个入口只接受自己的路径，普通 HTTP 请求交给 onRequest，没给时 404。
// 用假的 Directory 直接起 startGateway，不经数据库。
import https from 'node:https';
import { afterEach, describe, expect, test } from 'vitest';
import { DEFAULT_HEARTBEAT, DEFAULT_LIMITS } from '../src/config.ts';
import type { ClientLimits } from '../src/config.ts';
import type { AgentIdentity, ClientAuthResult, Directory } from '../src/directory.ts';
import { startGateway } from '../src/gateway.ts';
import type { Gateway, GatewayEntry } from '../src/gateway.ts';
import { createLogger } from '../src/log.ts';
import { generateCa, issueServerCert } from '../src/tls.ts';
import { openTestConnection } from '../../packages/test-kit/src/index.ts';
import type { ConnectResult, TestConnection } from '../../packages/test-kit/src/index.ts';

/** 记下每次调用的假 Directory：bearer 'agent-ok' 是中转端 a；'c:<身份>' 是使用端；'conflict' 回 409；其余 401。 */
class FakeDirectory implements Directory {
  readonly calls: string[] = [];
  owns = true;
  authenticateAgent(bearer: string): AgentIdentity | null {
    this.calls.push(`agent:${bearer}`);
    return bearer === 'agent-ok' ? { agentId: 'a', label: 'a' } : null;
  }
  authenticateClient(bearer: string): ClientAuthResult {
    this.calls.push(`client:${bearer}`);
    if (bearer === 'conflict') return { ok: false, status: 409, reason: 'no_vm' };
    if (bearer.startsWith('c:')) return { ok: true, identity: bearer.slice(2), label: bearer.slice(2), agentId: 'a' };
    return { ok: false, status: 401, reason: 'bad_token' };
  }
  ownsNow(): boolean {
    return this.owns;
  }
}

const ca = await generateCa({ commonName: 'DeepSea Test CA' });
const cert = await issueServerCert(ca, ['localhost', '127.0.0.1']);

let gw: Gateway | undefined;
const conns: TestConnection[] = [];
const lines: string[] = [];
afterEach(async () => {
  for (const c of conns.splice(0)) c.terminate();
  await gw?.close();
  gw = undefined;
  lines.length = 0;
});

async function start(dir: Directory, client: Partial<ClientLimits> = {}, entries?: GatewayEntry[]): Promise<Gateway> {
  gw = await startGateway({
    config: { limits: { client: { ...DEFAULT_LIMITS.client, ...client }, agent: DEFAULT_LIMITS.agent }, heartbeat: DEFAULT_HEARTBEAT },
    directory: dir,
    logger: createLogger((l) => lines.push(l)),
    entries: entries ?? [{ name: 'test', host: '127.0.0.1', port: 0, tls: { cert: cert.certPem, key: cert.keyPem }, paths: ['/agent', '/client'] }],
  });
  return gw;
}

async function connect(port: number, path: string, token: string | undefined): Promise<ConnectResult> {
  const r = await openTestConnection(`wss://localhost:${port}`, path, ca.certPem, token);
  if (r.ok) conns.push(r.conn);
  return r;
}

async function must(port: number, path: string, token: string): Promise<TestConnection> {
  const r = await connect(port, path, token);
  if (!r.ok) throw new Error(`connect failed: ${r.status ?? r.error}`);
  return r.conn;
}

describe('握手的检查顺序', () => {
  test('未知路径 404，不查 Directory；没有 Bearer 401，不查 Directory', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir);
    expect(await connect(g.port, '/other', 'c:x')).toMatchObject({ ok: false, status: 404 });
    expect(await connect(g.port, '/client', undefined)).toMatchObject({ ok: false, status: 401 });
    expect(await connect(g.port, '/agent', undefined)).toMatchObject({ ok: false, status: 401 });
    expect(dir.calls).toEqual([]);
  });

  test('凭据无效 401、没有 VM 409；/agent 只查中转端那一半，/client 只查使用端那一半', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir);
    expect(await connect(g.port, '/client', 'nope')).toMatchObject({ ok: false, status: 401 });
    expect(await connect(g.port, '/client', 'conflict')).toMatchObject({ ok: false, status: 409 });
    expect(await connect(g.port, '/agent', 'c:x')).toMatchObject({ ok: false, status: 401 });
    expect(await connect(g.port, '/client', 'agent-ok')).toMatchObject({ ok: false, status: 401 });
    expect(dir.calls).toEqual(['client:nope', 'client:conflict', 'agent:c:x', 'client:agent-ok']);
    // 失败的日志只有路径、状态码和类别
    const fails = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.event === 'auth_failed');
    expect(fails.map((e) => [e.path, e.status, e.reason])).toEqual([
      ['/client', 401, 'bad_token'],
      ['/client', 409, 'no_vm'],
      ['/agent', 401, 'bad_token'],
      ['/client', 401, 'bad_token'],
    ]);
    expect(lines.join('\n')).not.toContain('nope');
  });

  test('连接数在 authenticate 之后查：被 429 拒绝的握手也已调过 authenticateClient（票据已用掉）', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir, { maxConnections: 1 });
    await must(g.port, '/client', 'c:alice');
    expect(await connect(g.port, '/client', 'c:alice')).toMatchObject({ ok: false, status: 429 });
    expect(dir.calls).toEqual(['client:c:alice', 'client:c:alice']);
    // 连接数按身份计：另一个身份照样能连
    await must(g.port, '/client', 'c:bob');
  });

  test('按身份断开后计数立即还回，马上可以再连', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir, { maxConnections: 1 });
    const c = await must(g.port, '/client', 'c:alice');
    expect(g.disconnectIdentity('alice', 4001)).toBe(1);
    expect((await c.closed).code).toBe(4001);
    await must(g.port, '/client', 'c:alice');
    expect(g.disconnectIdentity('nobody', 4001)).toBe(0);
  });
});

describe('按身份共用的令牌桶', () => {
  const frames = (c: TestConnection, n: number, tag: string): void => {
    for (let i = 0; i < n; i++) c.send({ ch: 'rpc', id: `${tag}${i}`, method: 'session.list' });
  };

  // 第 1 轮审查 A4 改了这条：原来断言"最后一条断开后删掉，再连是满的桶"，那样断开重连就能拿到新额度；
  // 现在桶留到补满为止，补满前再连沿用剩下的额度（补满之后再连是满的，见下一条）
  test('同一身份两条连接共用；最后一条断开后、补满之前再连，沿用剩下的额度', async () => {
    const dir = new FakeDirectory();
    // 一份额度只有 3 帧，补充极慢：用完以后这个测试的时间内补不回来
    const g = await start(dir, { framesBurst: 3, framesPerSec: 0.01 });
    const agent = await must(g.port, '/agent', 'agent-ok');
    const c1 = await must(g.port, '/client', 'c:alice');
    const c2 = await must(g.port, '/client', 'c:alice');
    frames(c1, 2, 'a');
    frames(c2, 2, 'b');
    // 合计 4 帧，共用的桶只够 3 帧
    for (let i = 0; i < 3; i++) await agent.next((f) => f.method === 'session.list');
    await agent.expectNoFrame((f) => f.method === 'session.list', 200);
    c1.terminate();
    c2.terminate();
    await Promise.all([c1.closed, c2.closed]);
    // 等网关处理完两条连接的关闭（中转端收到 client_gone）
    await agent.next((f) => f.type === 'client_gone');
    await agent.next((f) => f.type === 'client_gone');
    const c3 = await must(g.port, '/client', 'c:alice');
    frames(c3, 1, 'c');
    await agent.expectNoFrame((f) => f.method === 'session.list', 200);
    expect(c3.isOpen).toBe(true);
  });

  test('最后一条断开后等到补满再连：是满的桶', async () => {
    const dir = new FakeDirectory();
    // 3 帧的额度按每秒 20 帧补，150 毫秒补满
    const g = await start(dir, { framesBurst: 3, framesPerSec: 20 });
    const agent = await must(g.port, '/agent', 'agent-ok');
    const c1 = await must(g.port, '/client', 'c:alice');
    frames(c1, 3, 'a');
    for (let i = 0; i < 3; i++) await agent.next((f) => f.method === 'session.list');
    c1.terminate();
    await c1.closed;
    await agent.next((f) => f.type === 'client_gone');
    await new Promise((r) => setTimeout(r, 300));
    const c2 = await must(g.port, '/client', 'c:alice');
    frames(c2, 3, 'b');
    for (let i = 0; i < 3; i++) expect(await agent.next((f) => f.method === 'session.list')).toBeDefined();
    // 没有因为留着的桶被误限速
    expect(lines.filter((l) => l.includes('"rate_limited"'))).toEqual([]);
  });

  test('setClientLimits：已有的积累量截到新上限，连着的连接也按新上限', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir, { framesBurst: 100, framesPerSec: 0.01 });
    const agent = await must(g.port, '/agent', 'agent-ok');
    const c = await must(g.port, '/client', 'c:alice');
    g.setClientLimits({ ...DEFAULT_LIMITS.client, framesBurst: 2, framesPerSec: 0.01 });
    frames(c, 4, 'a');
    for (let i = 0; i < 2; i++) await agent.next((f) => f.method === 'session.list');
    await agent.expectNoFrame((f) => f.method === 'session.list', 200);
    expect(c.isOpen).toBe(true);
  });

  test('转发前 ownsNow 为假：不转发，以 4002 关闭', async () => {
    const dir = new FakeDirectory();
    const g = await start(dir);
    const agent = await must(g.port, '/agent', 'agent-ok');
    const c = await must(g.port, '/client', 'c:alice');
    dir.owns = false;
    frames(c, 1, 'x');
    expect((await c.closed).code).toBe(4002);
    await agent.expectNoFrame((f) => f.method === 'session.list', 100);
  });
});

describe('entries', () => {
  function get(port: number, path: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = https.request({ host: '127.0.0.1', port, path, ca: ca.certPem, servername: 'localhost', agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
  }

  test('每个入口只接受自己的路径；普通 HTTP 请求交给 onRequest，没给时 404', async () => {
    const dir = new FakeDirectory();
    const tls = { cert: cert.certPem, key: cert.keyPem };
    const g = await start(dir, {}, [
      { name: 'agentEntry', host: '127.0.0.1', port: 0, tls, paths: ['/agent'] },
      {
        name: 'clientEntry',
        host: '127.0.0.1',
        port: 0,
        tls,
        paths: ['/client'],
        onRequest: (_req, res) => {
          res.writeHead(204);
          res.end();
        },
      },
    ]);
    const [agentPort, clientPort] = g.addresses.map((a) => a.port) as [number, number];
    expect(g.port).toBe(agentPort);
    expect(agentPort).not.toBe(clientPort);
    expect(await connect(agentPort, '/client', 'c:x')).toMatchObject({ ok: false, status: 404 });
    expect(await connect(clientPort, '/agent', 'agent-ok')).toMatchObject({ ok: false, status: 404 });
    expect(dir.calls).toEqual([]);
    await must(agentPort, '/agent', 'agent-ok');
    await must(clientPort, '/client', 'c:x');
    expect(await get(agentPort, '/client/api/login')).toBe(404);
    expect(await get(clientPort, '/anything')).toBe(204);
  });
});
