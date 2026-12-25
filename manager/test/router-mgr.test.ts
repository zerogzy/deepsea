// 路由的 mgr 通道的单元测试（p2-manager design.md 决策 9，任务 9.4）：管理端自己发给中转端的请求，
// cid 为 mgr 的帧不投递给使用端。连接用假的 Peer，超时用假时钟。
import { encodeStreamFrame } from '@deepsea/protocol';
import { describe, expect, test } from 'vitest';
import { createFakeClock } from '../../packages/test-kit/src/fake-clock.ts';
import { createLogger } from '../src/log.ts';
import { Router } from '../src/router.ts';
import type { Peer, RouterObserver } from '../src/router.ts';

class FakePeer implements Peer {
  sent: string[] = [];
  binary: Uint8Array[] = [];
  closed: Array<{ code: number; reason: string }> = [];
  bufferedAmount = 0;
  send(data: string | Uint8Array): void {
    if (typeof data === 'string') this.sent.push(data);
    else this.binary.push(data);
  }
  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }
  take(): any[] {
    const f = this.sent.map((s) => JSON.parse(s));
    this.sent = [];
    return f;
  }
}

function setup(observer: RouterObserver = {}) {
  const lines: string[] = [];
  const clock = createFakeClock();
  const router = new Router(createLogger((l) => lines.push(l)), undefined, { clock, observer });
  const logs = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { router, clock, lines, logs };
}

const text = (frame: unknown) => ({ data: JSON.stringify(frame), binary: false });

describe('requestAgent', () => {
  test('发出 cid 为 mgr 的请求，结果按 schema 校验后交回', async () => {
    const { router } = setup();
    const ap = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const p = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    const [fwd] = ap.take();
    expect(fwd).toEqual({ ch: 'rpc', id: expect.stringMatching(/^m\d+$/), method: 'agent.logout', params: {}, cid: 'mgr' });
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: {} }));
    expect(await p).toEqual({ ok: true, result: {} });
  });

  test('和转发的使用端请求交错时 ID 不相同，各自的响应各回各处', async () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    const ids: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < 5; i++) {
      router.handleClientMessage(client, text({ ch: 'rpc', id: `r${i}`, method: 'session.list', params: {} }));
      pending.push(router.requestAgent('a', 'session.list', {}, { timeoutMs: 1000 }));
    }
    const sent = ap.take();
    for (const f of sent) ids.push(f.id);
    expect(new Set(ids).size).toBe(10);
    expect(sent.filter((f) => f.cid === 'mgr')).toHaveLength(5);
    for (const f of sent) router.handleAgentMessage(agent, text({ ch: 'rpc', id: f.id, result: { sessions: [] } }));
    for (const r of await Promise.all(pending)) expect(r).toEqual({ ok: true, result: { sessions: [] } });
    // 使用端只收到它自己的 5 个响应，原 ID
    expect(cp.take().map((f) => f.id).sort()).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
  });

  test('中转端回错误：error 为 rpc，带原错误', async () => {
    const { router } = setup();
    const ap = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const p = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, error: { code: 'EXEC_FAILED', message: 'x' } }));
    expect(await p).toEqual({ ok: false, error: 'rpc', rpc: { code: 'EXEC_FAILED', message: 'x' } });
  });

  test('结果不合 schema：bad_result，记日志不带结果', async () => {
    const { router, logs } = setup();
    const ap = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const p = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { leaked: 'deepsea_secret_value' } }));
    expect(await p).toEqual({ ok: false, error: 'bad_result' });
    expect(logs().some((l) => l.event === 'mgr_bad_result')).toBe(true);
    expect(JSON.stringify(logs())).not.toContain('deepsea_secret_value');
  });

  test('中转端不在线：立即 agent_offline，不发帧', async () => {
    const { router } = setup();
    expect(await router.requestAgent('nobody', 'agent.logout', {}, { timeoutMs: 30_000 })).toEqual({ ok: false, error: 'agent_offline' });
  });

  test('等待中中转端断开：agent_offline；被新连接替换：agent_offline', async () => {
    const { router, clock } = setup();
    const ap = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const p1 = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    router.detachAgent(agent);
    expect(await p1).toEqual({ ok: false, error: 'agent_offline' });
    router.attachAgent('a', new FakePeer());
    const p2 = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    router.attachAgent('a', new FakePeer());
    expect(await p2).toEqual({ ok: false, error: 'agent_offline' });
    // 计时器都停掉了
    expect(clock.pending()).toBe(0);
  });

  test('超时：timeout；之后到的响应丢弃，也不到使用端', async () => {
    const { router, clock, logs } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    router.attachClient('c', 'a', cp);
    const p = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    const [fwd] = ap.take();
    clock.advance(29_999);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    clock.advance(1);
    expect(await p).toEqual({ ok: false, error: 'timeout' });
    expect(logs().some((l) => l.event === 'mgr_request_timeout' && l.method === 'agent.logout')).toBe(true);
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: {} }));
    expect(cp.take().filter((f) => f.ch === 'rpc')).toEqual([]);
  });

  test('别的中转端回了这个 ID：不算数', async () => {
    const { router } = setup();
    const ap = new FakePeer();
    const bp = new FakePeer();
    const agentA = router.attachAgent('a', ap);
    const agentB = router.attachAgent('b', bp);
    const p = router.requestAgent('a', 'agent.logout', {}, { timeoutMs: 30_000 });
    const [fwd] = ap.take();
    router.handleAgentMessage(agentB, text({ ch: 'rpc', id: fwd.id, result: {} }));
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    router.handleAgentMessage(agentA, text({ ch: 'rpc', id: fwd.id, result: {} }));
    expect(await p).toEqual({ ok: true, result: {} });
  });
});

describe('cid 为 mgr 的帧不投递给使用端', () => {
  function subscribed(observer: RouterObserver = {}) {
    const s = setup(observer);
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = s.router.attachAgent('a', ap);
    const client = s.router.attachClient('c', 'a', cp);
    // 使用端订阅了 s1
    s.router.handleClientMessage(client, text({ ch: 'rpc', id: 'sub', method: 'session.subscribe', params: { sid: 's1', afterSeq: 0 } }));
    const [fwd] = ap.take();
    s.router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: {} }));
    cp.take();
    return { ...s, ap, cp, agent, client };
  }

  test('会话事件交给 observer.mgr，订阅了同一会话的使用端收不到', () => {
    const seen: unknown[] = [];
    const { router, agent, cp } = subscribed({ mgr: (id, f) => seen.push([id, f]) });
    router.handleAgentMessage(agent, text({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'x' }, cid: 'mgr' }));
    expect(cp.take()).toEqual([]);
    expect(seen).toEqual([['a', { ch: 'session', sid: 's1', seq: 1, msg: { type: 'x' }, cid: 'mgr' }]]);
  });

  test('subscription_lost 交给 observer.mgr，使用端收不到', () => {
    const seen: unknown[] = [];
    const { router, agent, cp } = subscribed({ mgr: (_id, f) => seen.push(f) });
    router.handleAgentMessage(agent, text({ ch: 'ctl', type: 'subscription_lost', sid: 's1', oldestSeq: 5, cid: 'mgr' }));
    expect(cp.take()).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  test('流帧直接丢弃：使用端收不到，也不交给 observer', () => {
    const seen: unknown[] = [];
    const { router, agent, cp, ap, client } = subscribed({ mgr: (_id, f) => seen.push(f) });
    // 使用端开了 streamId 1 的流，cid 为 mgr 的同号流帧也不能到它
    router.handleClientMessage(client, text({ ch: 'rpc', id: 'e1', method: 'exec.stream', params: { streamId: 1, command: 'true' } }));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: {} }));
    cp.take();
    router.handleAgentMessage(agent, { data: encodeStreamFrame({ op: 'data', streamId: 1, data: Uint8Array.of(1, 2) }, 'mgr'), binary: true });
    expect(cp.binary).toHaveLength(0);
    expect(seen).toEqual([]);
    // 对照：同一帧带使用端自己的 cid 时照常到
    router.handleAgentMessage(agent, { data: encodeStreamFrame({ op: 'data', streamId: 1, data: Uint8Array.of(1, 2) }, client.cid), binary: true });
    expect(cp.binary).toHaveLength(1);
  });

  test('observer.mgr 抛错：记 internal_error，路由照常', () => {
    const { router, agent, cp, logs } = subscribed({
      mgr: () => {
        throw new TypeError('boom');
      },
    });
    router.handleAgentMessage(agent, text({ ch: 'session', sid: 's1', seq: 1, msg: {}, cid: 'mgr' }));
    expect(logs().some((l) => l.event === 'internal_error' && l.errorName === 'TypeError')).toBe(true);
    // 发给使用端自己的那份照常到
    router.handleAgentMessage(agent, text({ ch: 'session', sid: 's1', seq: 1, msg: {}, cid: 'c1' }));
    expect(cp.take()).toEqual([{ ch: 'session', sid: 's1', seq: 1, msg: {} }]);
  });
});
