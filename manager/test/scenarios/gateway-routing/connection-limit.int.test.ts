// 场景测试：gateway-routing / 每个使用端的并发连接数有上限
// 依据：specs/gateway-routing/spec.md；design.md 决策 11「每个使用端的并发连接数」（上限在 limits.client.maxConnections，
// 默认 8；按客户端名即 token 计数；在鉴权通过之后、升级之前检查，达到上限回 HTTP 429、不升级；
// 日志 too_many_connections：client、path；连接关闭时计数减 1）。日志事件见 manager/src/log.ts。
// token 都是测试网关现生成的假凭据。
import { afterEach, describe, expect, test } from 'vitest';
import { DEFAULT_LIMITS } from '../../../src/config.ts';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { ConnectResult, TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { autoReply, isResponse, sendRpc } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

// 形状和真 token 一样、但不在配置里的假 token
const WRONG_TOKEN = 'deepsea-wrong-token-0123456789abcdefghijklmnopqrstuv';

/** 每条连接各发一个请求，确认都得到响应、连接都还开着。 */
async function expectAllServing(conns: TestConnection[], tag: string): Promise<void> {
  conns.forEach((c, i) => sendRpc(c, `${tag}-${i}`, 'exec', { command: `${tag}-${i}` }));
  for (const [i, c] of conns.entries()) {
    const res = await c.next(isResponse(`${tag}-${i}`));
    expect(res.result).toBeDefined();
    expect(c.isOpen).toBe(true);
  }
}

/** 日志里不含任何配置的 token。 */
function expectNoTokensInLogs(g: TestGateway): void {
  const all = g.logLines.join('\n');
  for (const a of g.config.agents) expect(all).not.toContain(g.agentToken(a.id));
  for (const c of g.config.clients) expect(all).not.toContain(g.clientToken(c.name));
}

/** 只取握手结果的要点（连接成功时不把整个 ws 对象连同 Authorization 头打进断言输出）。 */
function outcome(r: ConnectResult): { ok: boolean; status?: number; error?: string } {
  return r.ok ? { ok: true } : { ok: false, status: r.status, error: r.error };
}
const REJECTED_429 = { ok: false, status: 429, error: undefined };
const REJECTED_401 = { ok: false, status: 401, error: undefined };

const countLogs = (g: TestGateway, event: string): number => g.logs().filter((e) => e.event === event).length;

/** 等管理端记下的 client_disconnected 达到 n 条（确认管理端已经处理完连接关闭）。 */
async function waitDisconnectedCount(g: TestGateway, n: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (countLogs(g, 'client_disconnected') < n) {
    if (Date.now() > deadline) throw new Error(`client_disconnected did not reach ${n} within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('gateway-routing / 每个使用端的并发连接数有上限 / 超过并发连接上限', () => {
  test('配置的上限：再来一条同 token 的连接，握手收到 429、不升级；已有连接照常收发；日志记名称和路径、不含 token', async () => {
    const max = 3;
    gw = await startTestGateway({
      clients: [
        { name: 'c1', agentId: 'agent-a' },
        { name: 'c2', agentId: 'agent-a' },
      ],
      limits: { client: { maxConnections: max } },
    });
    const A = await gw.connectAgent('agent-a');
    autoReply(A);

    const conns: TestConnection[] = [];
    for (let i = 0; i < max; i++) conns.push(await gw.connectClient('c1'));

    const r = await gw.connect('/client', gw.clientToken('c1'));
    // 握手被 HTTP 429 拒绝：ok 为 false 且带状态码，说明没有升级成 WebSocket
    expect(outcome(r)).toEqual(REJECTED_429);

    // 已有的连接不受影响
    await expectAllServing(conns, 'after-429');

    const entry = await gw.waitForLog('too_many_connections');
    expect(entry.client).toBe('c1');
    expect(entry.path).toBe('/client');
    expectNoTokensInLogs(gw);

    // 上限按使用端（token）计：另一个使用端不受影响
    const other = await gw.connectClient('c2');
    await expectAllServing([other], 'other');
  });

  test('默认上限 8：第 9 条连接收到 429，前 8 条照常收发', async () => {
    expect(DEFAULT_LIMITS.client.maxConnections).toBe(8);
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    autoReply(A);

    const conns: TestConnection[] = [];
    for (let i = 0; i < 8; i++) conns.push(await gw.connectClient('client-agent-a'));
    expect(outcome(await gw.connect('/client', gw.clientToken('client-agent-a')))).toEqual(REJECTED_429);
    await expectAllServing(conns, 'default');
    expectNoTokensInLogs(gw);
  });

  test('上限在鉴权通过之后才检查：达到上限时错误的 token 仍然得到鉴权失败（401），不是 429', async () => {
    gw = await startTestGateway({ limits: { client: { maxConnections: 1 } } });
    await gw.connectClient('client-agent-a');
    expect(outcome(await gw.connect('/client', WRONG_TOKEN))).toEqual(REJECTED_401);
    expect(outcome(await gw.connect('/client', gw.clientToken('client-agent-a')))).toEqual(REJECTED_429);
    const all = gw.logLines.join('\n');
    expect(all).not.toContain(WRONG_TOKEN);
    expectNoTokensInLogs(gw);
  });
});

describe('gateway-routing / 每个使用端的并发连接数有上限 / 断开一条后可以再连', () => {
  test.each([
    ['正常关闭', (c: TestConnection) => void c.close()],
    ['断线（不走关闭握手）', (c: TestConnection) => c.terminate()],
  ])('%s其中一条后，新连接成功，并且照常收发', async (_name, drop) => {
    const max = 2;
    gw = await startTestGateway({ limits: { client: { maxConnections: max } } });
    const A = await gw.connectAgent('agent-a');
    autoReply(A);

    const conns: TestConnection[] = [];
    for (let i = 0; i < max; i++) conns.push(await gw.connectClient('client-agent-a'));
    // 前提：确实已经到了上限
    expect(outcome(await gw.connect('/client', gw.clientToken('client-agent-a')))).toEqual(REJECTED_429);

    const before = countLogs(gw, 'client_disconnected');
    drop(conns[0]!);
    await conns[0]!.closed;
    // 等管理端处理完这条连接的关闭，再发起新连接
    await waitDisconnectedCount(gw, before + 1);

    const r = await gw.connect('/client', gw.clientToken('client-agent-a'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await expectAllServing([conns[1]!, r.conn], 'reconnected');

    // 计数仍然准确：又到了上限，再来一条还是 429
    expect(outcome(await gw.connect('/client', gw.clientToken('client-agent-a')))).toEqual(REJECTED_429);
  });
});
