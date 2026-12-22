// 场景测试：agent-connection / 中转端主动连接管理端
// 依据：specs/agent-connection/spec.md；design.md 决策 6、11。
// 「中转端不开放端口」场景放在端到端测试里（要在开发 VM 里查监听端口），不在这里。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../../../../manager/test/scenarios/helpers.ts';
import { Cleanups, FAKE_LISTED_SETTINGS, FakeSessions, fakeClaudeSessionId, LogCollector, startAgent } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-connection / 中转端主动连接管理端 / 启动后连上管理端', () => {
  test('中转端连上后，管理端把它登记为 token 对应的中转端，请求能经管理端送到它', async () => {
    const gw = await startTestGateway({ agents: ['agent-a', 'agent-b'] });
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const sessions = new FakeSessions();
    sessions.sessions.set('sess-b1', { state: 'idle', lastSeq: 3 });
    const cids: string[] = [];
    let onConnected = 0;

    // 用 agent-b 的 token：管理端应当把它登记为 agent-b，而不是别的中转端
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-b'),
      handlers: {
        ...sessions.handlers(),
        'session.list': (_p, ctx) => {
          cids.push(ctx.cid);
          return { sessions: [...sessions.sessions].map(([sid, s]) => ({ sid, ...s, claudeSessionId: fakeClaudeSessionId(sid), pending: 0, ...FAKE_LISTED_SETTINGS })) };
        },
      },
      onConnected: () => onConnected++,
      backoff: { initialMs: 100, maxMs: 400, jitter: 0 },
      logger: log.logger,
    });

    const online = await gw.waitForLog('agent_online', (e) => e.agentId === 'agent-b', 3000);
    expect(online.agentId).toBe('agent-b');
    await log.waitFor('connected', { timeoutMs: 3000 });
    expect(conn.connected).toBe(true);
    expect(onConnected).toBe(1);

    // 绑定 agent-b 的使用端能经管理端调到这台中转端的 handlers
    const b = await gw.connectClient('client-agent-b');
    sendRpc(b, 'r1', 'session.list', {});
    const res = await b.next(isResponse('r1'), 3000);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({ sessions: [{ sid: 'sess-b1', state: 'idle', lastSeq: 3, claudeSessionId: fakeClaudeSessionId('sess-b1'), pending: 0, ...FAKE_LISTED_SETTINGS }] });
    expect(cids).toHaveLength(1);
    expect(typeof cids[0]).toBe('string');

    // agent-a 没有上线：绑定 agent-a 的使用端收到 AGENT_OFFLINE
    const a = await gw.connectClient('client-agent-a');
    sendRpc(a, 'r2', 'session.list', {});
    expect((await a.next(isResponse('r2'), 3000)).error.code).toBe('AGENT_OFFLINE');
    expect(gw.logs().some((e) => e.event === 'agent_online' && e.agentId === 'agent-a')).toBe(false);

    // 正常连上时日志里也不出现 token
    expect(log.text()).not.toContain(gw.agentToken('agent-b'));
  });

  test('close 之后断开连接、不再重连，管理端把它标为离线', async () => {
    const gw = await startTestGateway();
    cleanups.add(() => gw.close());
    const log = new LogCollector();
    const conn = startAgent(cleanups, {
      url: `${gw.url}/agent`,
      ca: gw.ca,
      token: gw.agentToken('agent-a'),
      handlers: new FakeSessions().handlers(),
      backoff: { initialMs: 100, maxMs: 400, jitter: 0 },
      logger: log.logger,
    });
    await gw.waitForLog('agent_online', (e) => e.agentId === 'agent-a', 3000);

    await conn.close();
    expect(conn.connected).toBe(false);
    await gw.waitForLog('agent_offline', (e) => e.agentId === 'agent-a', 3000);
    // 等过几个退避周期，不应再连上
    await new Promise((r) => setTimeout(r, 600));
    expect(gw.logs().filter((e) => e.event === 'agent_online')).toHaveLength(1);
  });
});
