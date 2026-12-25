// 场景测试（数据库模式）：gateway-routing / 中转端连接鉴权、客户端连接鉴权和绑定；入口和路径（design.md 决策 2）
// 依据：openspec/changes/p2-manager/specs/gateway-routing/spec.md「中转端连接鉴权」「客户端连接鉴权和绑定」，
// design.md 决策 2（三个入口：中转端入口只有 /agent，使用端入口只有 /client、/client/api/*，不在表里的路径一律 404）、
// 决策 4（票据）、决策 5（Directory；握手的检查顺序：路径 → Bearer → authenticate* → 连接数 → 升级）。
//
// 配置文件模式下的同名场景在 auth.int.test.ts，这里不动它们。"已销毁的 VM 的凭据"要销毁 VM，放第 9 组。
// 凭据都是测试管理端现生成的，或形状对、但不存在的假凭据。
import https from 'node:https';
import { WS_CLOSE_CODES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { ConnectResult, TestConnection, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { openTestConnection } from '../../../../packages/test-kit/src/gateway.ts';
import {
  handshakeOutcome,
  isRequest,
  isResponse,
  mustConnectAgent,
  mustConnectClient,
  sendRpc,
  subWithVm,
} from '../helpers.ts';

const PASSWORD = 'deepsea-test-pass-1';
// 形状和真凭据一样、但管理端没有签发过的假凭据
const WRONG_AGENT_TOKEN = `deepsea_at_${'A'.repeat(43)}`;
const WRONG_TICKET = `deepsea_tk_${'A'.repeat(43)}`;

let tm: TestManager | undefined;
/** 直接用 openTestConnection 开的连接（不经 tm，tm.stop 不会断开它们）。 */
const extraConns: TestConnection[] = [];
afterEach(async () => {
  for (const c of extraConns.splice(0)) c.terminate();
  await tm?.stop();
  tm = undefined;
});

/** 在某个入口的端口上按任意路径握手（测"这个入口上没有这个路径"）。 */
function connectAt(m: TestManager, port: number, path: string, token: string | undefined): Promise<ConnectResult> {
  return openTestConnection(`wss://localhost:${port}`, path, m.ca, token, {}, (c) => extraConns.push(c));
}

/** 向某个入口发一个普通 HTTPS 请求，返回状态码。 */
function httpsStatus(m: TestManager, port: number, method: string, path: string, body?: unknown): Promise<number> {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: 'localhost',
        port,
        servername: 'localhost',
        ca: m.ca,
        method,
        path,
        headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.on('error', reject);
      },
    );
    req.once('error', reject);
    req.end(payload);
  });
}

describe('gateway-routing / 中转端连接鉴权 / token 错误（数据库模式）', () => {
  test('错误的接入凭据、没有 Authorization 头：握手 401，不建立 WebSocket；对照：正确的凭据能连上', async () => {
    tm = await startTestManager();
    const { agentToken } = await tm.createVm('vm-a');

    expect(handshakeOutcome(await tm.connectAgent(WRONG_AGENT_TOKEN))).toEqual({ ok: false, status: 401 });
    expect(handshakeOutcome(await tm.connectAgent(undefined))).toEqual({ ok: false, status: 401 });
    expect(handshakeOutcome(await tm.connectAgent(undefined, { header: `Basic ${agentToken}` }))).toEqual({ ok: false, status: 401 });

    const r = await tm.connectAgent(agentToken);
    expect(r.ok).toBe(true);
  });

  test('拿子账号的票据连中转端接入地址：握手 401', async () => {
    tm = await startTestManager();
    await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const ticket = await tm.loginTicket('alice', PASSWORD);
    expect(handshakeOutcome(await tm.connectAgent(ticket))).toEqual({ ok: false, status: 401 });
  });
});

describe('gateway-routing / 中转端连接鉴权 / 同一台中转端重复连接（数据库模式）', () => {
  test('同一个接入凭据的新连接接入后，旧连接以 4000 关闭，使用端的请求转给新连接', async () => {
    tm = await startTestManager();
    const { agentToken } = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const oldConn = await mustConnectAgent(tm, agentToken);
    const newConn = await mustConnectAgent(tm, agentToken);
    expect((await oldConn.closed).code).toBe(WS_CLOSE_CODES.replaced);
    expect(newConn.isOpen).toBe(true);

    const a = await mustConnectClient(tm, await tm.loginTicket('alice', PASSWORD));
    sendRpc(a, 'r1', 'session.list', {});
    const req = await newConn.next(isRequest);
    expect(req.method).toBe('session.list');
    newConn.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
    expect((await a.next(isResponse('r1'))).result).toEqual({ sessions: [] });
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / 用票据连接', () => {
  test('分到 vm-a 的 alice 用刚换到的票据握手成功，请求都转给 vm-a 的中转端，别的中转端收不到', async () => {
    tm = await startTestManager();
    const a = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const b = await subWithVm(tm, 'bob', PASSWORD, 'vm-b');
    const A = await mustConnectAgent(tm, a.agentToken);
    const B = await mustConnectAgent(tm, b.agentToken);

    const r = await tm.connectClient(await tm.loginTicket('alice', PASSWORD));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const alice = r.conn;

    const bMark = B.frames.length;
    sendRpc(alice, 'r1', 'session.list', {});
    sendRpc(alice, 'r2', 'exec', { command: 'echo hi' });
    const req1 = await A.next(isRequest);
    const req2 = await A.next(isRequest);
    expect([req1.method, req2.method]).toEqual(['session.list', 'exec']);
    A.send({ ch: 'rpc', id: req1.id, result: { sessions: [] } });
    A.send({ ch: 'rpc', id: req2.id, result: { exitCode: 0, signal: null, stdout: 'hi\n', stderr: '', timedOut: false, truncated: false } });
    expect((await alice.next(isResponse('r1'))).result).toEqual({ sessions: [] });
    expect((await alice.next(isResponse('r2'))).result.stdout).toBe('hi\n');

    // vm-b 的中转端什么都没收到
    await B.expectNoFrame(() => true, 200);
    expect(B.frames.slice(bMark)).toEqual([]);
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / 没有 VM 时握手', () => {
  test('没有分到 VM 的子账号用有效票据握手：HTTP 409，不升级', async () => {
    tm = await startTestManager();
    await tm.createSubAccount('carol', PASSWORD);
    const ticket = await tm.loginTicket('carol', PASSWORD);
    expect(handshakeOutcome(await tm.connectClient(ticket))).toEqual({ ok: false, status: 409 });
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / 停用前换到的票据', () => {
  test('换到票据后、握手前被停用，再用这张票据握手：HTTP 401', async () => {
    tm = await startTestManager();
    const { subId } = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const ticket = await tm.loginTicket('alice', PASSWORD);
    const s = await tm.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${subId}/disable`)).status).toBe(204);
    expect(handshakeOutcome(await tm.connectClient(ticket))).toEqual({ ok: false, status: 401 });
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / token 错误（数据库模式）', () => {
  test('没有签发过的票据、没有 Authorization 头、不是 Bearer：握手 401', async () => {
    tm = await startTestManager();
    await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const ticket = await tm.loginTicket('alice', PASSWORD);

    expect(handshakeOutcome(await tm.connectClient(WRONG_TICKET))).toEqual({ ok: false, status: 401 });
    expect(handshakeOutcome(await tm.connectClient(undefined))).toEqual({ ok: false, status: 401 });
    expect(handshakeOutcome(await tm.connectClient(undefined, { header: `Basic ${ticket}` }))).toEqual({ ok: false, status: 401 });
    // 拿记住登录的凭据当票据也不行
    const refresh = await tm.login('alice', PASSWORD);
    expect(handshakeOutcome(await tm.connectClient(refresh))).toEqual({ ok: false, status: 401 });
  });
});

describe('gateway-routing / 客户端连接鉴权和绑定 / 拿中转端 token 连客户端接入地址（数据库模式）', () => {
  test('用 VM 的接入凭据连 /client：握手 401', async () => {
    tm = await startTestManager();
    const { agentToken } = await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    expect(handshakeOutcome(await tm.connectClient(agentToken))).toEqual({ ok: false, status: 401 });
  });
});

describe('gateway-routing / 入口和路径（design.md 决策 2：不在表里的路径一律 404）', () => {
  test('中转端入口上没有 /client：带有效票据握手回 404，票据没有被用掉', async () => {
    tm = await startTestManager();
    await subWithVm(tm, 'alice', PASSWORD, 'vm-a');
    const ticket = await tm.loginTicket('alice', PASSWORD);

    expect(handshakeOutcome(await connectAt(tm, tm.app.agentEntry.port, '/client', ticket))).toEqual({ ok: false, status: 404 });
    // 先查路径（决策 5 的检查顺序），所以这张票据还能在使用端入口上用
    const r = await tm.connectClient(ticket);
    expect(r.ok).toBe(true);
  });

  test('使用端入口上没有 /agent：带有效接入凭据握手回 404', async () => {
    tm = await startTestManager();
    const { agentToken } = await tm.createVm('vm-a');
    expect(handshakeOutcome(await connectAt(tm, tm.app.clientEntry.port, '/agent', agentToken))).toEqual({ ok: false, status: 404 });
    // 对照：同一个凭据在中转端入口上能连上
    expect((await tm.connectAgent(agentToken)).ok).toBe(true);
  });

  test('中转端入口上没有 /client/api/*，两个 HTTPS 入口上都没有后台；其他路径的握手 404', async () => {
    tm = await startTestManager();
    const { agentToken } = await tm.createVm('vm-a');
    const agentPort = tm.app.agentEntry.port;
    const clientPort = tm.app.clientEntry.port;

    expect(await httpsStatus(tm, agentPort, 'POST', '/client/api/login', { username: 'alice', password: PASSWORD })).toBe(404);
    expect(await httpsStatus(tm, agentPort, 'POST', '/admin/api/login', tm.admin)).toBe(404);
    expect(await httpsStatus(tm, clientPort, 'POST', '/admin/api/login', tm.admin)).toBe(404);
    expect(await httpsStatus(tm, agentPort, 'GET', '/')).toBe(404);
    expect(await httpsStatus(tm, clientPort, 'GET', '/')).toBe(404);

    expect(handshakeOutcome(await connectAt(tm, agentPort, '/other', agentToken))).toEqual({ ok: false, status: 404 });
    expect(handshakeOutcome(await connectAt(tm, clientPort, '/other', agentToken))).toEqual({ ok: false, status: 404 });
  });
});
