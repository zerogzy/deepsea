// 单元测试：审计订阅（p2-manager 任务 13.6，design.md 决策 10「订阅」）：游标、缺口、背压。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { LeakAlerter } from '../src/audit/leak-detect.ts';
import { AuditSubscriber, PAUSE_BYTES, RESUME_BYTES } from '../src/audit/subscriber.ts';
import type { AuditRecord } from '../src/audit/types.ts';
import { AuditWriter } from '../src/audit/writer.ts';
import { readRecords } from '../src/audit/query.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';

const VM = 'vm-0000000000a1';
const stores: Store[] = [];
const writers: AuditWriter[] = [];
afterEach(async () => {
  for (const w of writers.splice(0)) await w.close();
  for (const s of stores.splice(0)) s.close();
});

type Call = { vmId: string; method: string; params: Record<string, unknown> };

function setup(o: { sessions?: string[]; subscribeFails?: boolean } = {}) {
  const root = makeTempDir('audit-sub');
  const store = openStore(path.join(root, 'deepsea.db'));
  stores.push(store);
  store.vms.insert({ id: VM, name: 'vm-a', cpuCount: 1, memoryMib: 1024, diskGib: 16, state: 'ready', agentTokenHash: null, createdAt: 1 });
  const clock = createFakeClock();
  const logs: string[] = [];
  const logger = createLogger((l) => logs.push(l));
  const dir = path.join(root, 'audit');
  const calls: Call[] = [];
  const flows: Array<[string, boolean]> = [];
  const results: Array<{ vmId: string; sid: string; seq: number; msg: Record<string, unknown> }> = [];
  let sub: AuditSubscriber | undefined;
  const writer = new AuditWriter({ dir, store, clock, logger, onPending: (n) => sub?.onPending(n) });
  writers.push(writer);
  const leak = new LeakAlerter({ store, clock, logger });
  sub = new AuditSubscriber({ store, clock, logger, writer, leak, onResult: (vmId, sid, seq, msg) => results.push({ vmId, sid, seq, msg }) });
  let failSubscribe = o.subscribeFails ?? false;
  const request = (async (vmId: string, method: string, params: Record<string, unknown>) => {
    calls.push({ vmId, method, params });
    if (method === 'session.list') return { ok: true, result: { sessions: (o.sessions ?? []).map((sid) => ({ sid })) } };
    if (method === 'session.subscribe' && failSubscribe) return { ok: false, error: 'rpc', rpc: { code: 'NO_SESSION', message: 'x' } };
    return { ok: true, result: {} };
  }) as unknown as Parameters<AuditSubscriber['attach']>[0];
  sub.attach(request, (vmId, paused) => {
    flows.push([vmId, paused]);
    return true;
  });
  const subscribes = () => calls.filter((c) => c.method === 'session.subscribe').map((c) => c.params);
  const records = async (): Promise<AuditRecord[]> => {
    await writer.flush();
    return (await readRecords(dir, store.auditIndex.query({ limit: 200 }))).reverse() as AuditRecord[];
  };
  const event = (sid: string, seq: number, msg: Record<string, unknown>) => sub.onMgrFrame(VM, { ch: 'session', sid, seq, msg, cid: 'mgr' });
  const lost = (sid: string, oldestSeq: number) => sub.onMgrFrame(VM, { ch: 'ctl', type: 'subscription_lost', sid, oldestSeq, cid: 'mgr' });
  return {
    store,
    clock,
    logs,
    writer,
    sub,
    calls,
    flows,
    results,
    subscribes,
    records,
    event,
    lost,
    setFail: (v: boolean) => {
      failSubscribe = v;
    },
  };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('连上时', () => {
  test('列出会话，按游标订阅（没有取 0），列表里没有的会话删掉游标', async () => {
    const t = setup({ sessions: ['s1', 's2'] });
    t.store.auditCursors.set(VM, 's1', 5);
    t.store.auditCursors.set(VM, 'gone', 9);
    await t.sub.connected(VM);
    expect(t.calls[0]).toMatchObject({ vmId: VM, method: 'session.list' });
    expect(t.subscribes()).toEqual([
      { sid: 's1', afterSeq: 5 },
      { sid: 's2', afterSeq: 0 },
    ]);
    expect(t.store.auditCursors.get(VM, 'gone')).toBeUndefined();
    expect(t.store.auditCursors.get(VM, 's1')).toBe(5);
  });

  test('转发的 session.open 成功时订阅一次；已订阅的不重复；断开后重连再订阅', async () => {
    const t = setup({ sessions: ['s1'] });
    await t.sub.connected(VM);
    t.sub.sessionOpened(VM, 's1');
    t.sub.sessionOpened(VM, 'new');
    t.sub.sessionOpened(VM, 'new');
    await tick();
    expect(t.subscribes()).toEqual([
      { sid: 's1', afterSeq: 0 },
      { sid: 'new', afterSeq: 0 },
    ]);
    t.sub.disconnected(VM);
    await t.sub.connected(VM);
    expect(t.subscribes()).toHaveLength(3);
  });

  // 第 1 轮审查 B1：网关替换同一台中转端的连接时只对新连接调 connected，旧的不调 disconnected
  test('没有 disconnected 又来一次 connected（连接被替换）：当作新连接，以游标为 afterSeq 重新订阅全部会话', async () => {
    const t = setup({ sessions: ['s1', 's2'] });
    await t.sub.connected(VM);
    t.event('s1', 1, { type: 'assistant' });
    t.event('s1', 2, { type: 'assistant' });
    t.sub.sessionOpened(VM, 's3');
    await tick();
    expect(t.subscribes()).toHaveLength(3);
    await t.sub.connected(VM);
    expect(t.subscribes().slice(3)).toEqual([
      { sid: 's1', afterSeq: 2 },
      { sid: 's2', afterSeq: 0 },
    ]);
  });

  test('订阅失败记日志，之后可以再订阅', async () => {
    const t = setup({ subscribeFails: true });
    await t.sub.connected(VM);
    t.sub.sessionOpened(VM, 's1');
    await tick();
    expect(t.logs.some((l) => l.includes('audit_subscribe_failed') && l.includes('NO_SESSION'))).toBe(true);
    t.setFail(false);
    t.sub.sessionOpened(VM, 's1');
    await tick();
    expect(t.subscribes()).toHaveLength(2);
  });
});

describe('事件和游标', () => {
  test('每条完整消息写一条记录；重复的序号跳过；stream_event 推进游标但不记', async () => {
    const t = setup({ sessions: ['s1'] });
    await t.sub.connected(VM);
    t.event('s1', 1, { type: 'user', text: 'hi' });
    t.event('s1', 2, { type: 'stream_event', delta: 'x' });
    t.event('s1', 2, { type: 'assistant', text: 'dup' });
    t.event('s1', 1, { type: 'user', text: 'dup' });
    t.event('s1', 3, { type: 'assistant', text: 'ok' });
    const recs = await t.records();
    expect(recs.map((r) => [r.kind, (r as { seq: number }).seq])).toEqual([
      ['message', 1],
      ['message', 3],
    ]);
    expect(recs[0]).toMatchObject({ cat: 'chat', sid: 's1', message: { type: 'user', text: 'hi' }, vm: { id: VM, name: 'vm-a' } });
    expect(t.store.auditCursors.get(VM, 's1')).toBe(3);
  });

  test('只有 stream_event 时游标照样推进并存下', async () => {
    const t = setup();
    t.event('s1', 7, { type: 'stream_event' });
    await t.writer.flush();
    expect(await t.records()).toEqual([]);
    expect(t.store.auditCursors.get(VM, 's1')).toBe(7);
  });

  test('数据库里的游标等记录写完才存', async () => {
    const t = setup();
    t.event('s1', 1, { type: 'user' });
    expect(t.store.auditCursors.get(VM, 's1')).toBeUndefined();
    await t.writer.flush();
    expect(t.store.auditCursors.get(VM, 's1')).toBe(1);
  });

  test('result 交给用量统计；其余不交', async () => {
    const t = setup();
    t.event('s1', 1, { type: 'assistant' });
    t.event('s1', 2, { type: 'result', total_cost_usd: 0.1 });
    expect(t.results).toEqual([{ vmId: VM, sid: 's1', seq: 2, msg: { type: 'result', total_cost_usd: 0.1 } }]);
  });

  test('消息里有 Claude 凭据时写外泄告警，来源 chat，带审计 ID', async () => {
    const t = setup();
    t.event('s1', 1, { type: 'assistant', content: [{ type: 'tool_use', input: { file_path: '/root/.claude/.credentials.json' } }] });
    const recs = await t.records();
    const alerts = t.store.alerts.list({ limit: 10, unresolvedOnly: false });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'credential_leak', vmId: VM, source: 'chat', detail: { count: 1, auditIds: [recs[0]!.id] } });
  });

  test('不像事件的帧忽略', async () => {
    const t = setup();
    for (const f of [null, 1, 'x', {}, { ch: 'session', sid: 's1' }, { ch: 'session', sid: 's1', seq: 1, msg: null }, { ch: 'ctl', type: 'subscription_lost', sid: 's1' }]) t.sub.onMgrFrame(VM, f);
    expect(await t.records()).toEqual([]);
  });
});

describe('subscription_lost', () => {
  test('缺口记录的范围是游标 + 1 到 oldestSeq − 1，游标设为 oldestSeq − 1 并以它重新订阅', async () => {
    const t = setup({ sessions: ['s1'] });
    await t.sub.connected(VM);
    t.event('s1', 3, { type: 'user' });
    t.lost('s1', 10);
    await tick();
    const recs = await t.records();
    expect(recs[1]).toMatchObject({ cat: 'chat', kind: 'gap', sid: 's1', fromSeq: 4, toSeq: 9 });
    expect(t.store.auditCursors.get(VM, 's1')).toBe(9);
    expect(t.subscribes()).toEqual([
      { sid: 's1', afterSeq: 0 },
      { sid: 's1', afterSeq: 9 },
    ]);
    t.event('s1', 9, { type: 'user', text: 'old' });
    t.event('s1', 10, { type: 'user', text: 'new' });
    expect((await t.records()).map((r) => (r as { seq?: number }).seq ?? r.kind)).toEqual([3, 'gap', 10]);
  });

  test('没有漏掉（oldestSeq 正好接上游标）时不写缺口，照样重新订阅', async () => {
    const t = setup();
    t.event('s1', 4, { type: 'user' });
    t.lost('s1', 5);
    t.lost('s1', 2);
    await tick();
    expect((await t.records()).map((r) => r.kind)).toEqual(['message']);
    expect(t.subscribes()).toEqual([
      { sid: 's1', afterSeq: 4 },
      { sid: 's1', afterSeq: 4 },
    ]);
  });
});

describe('背压', () => {
  test('待写超过 8 MiB 时对在线的中转端暂停，降到 2 MiB 以下恢复；正好 8 MiB 不停', async () => {
    const t = setup();
    await t.sub.connected(VM);
    await t.sub.connected('vm-0000000000b2');
    t.sub.onPending(PAUSE_BYTES);
    expect(t.flows).toEqual([]);
    t.sub.onPending(PAUSE_BYTES + 1);
    expect(t.flows).toEqual([
      [VM, true],
      ['vm-0000000000b2', true],
    ]);
    expect(t.sub.paused).toBe(true);
    t.sub.onPending(PAUSE_BYTES + 100);
    t.sub.onPending(RESUME_BYTES);
    expect(t.flows).toHaveLength(2);
    t.sub.onPending(RESUME_BYTES - 1);
    expect(t.flows.slice(2)).toEqual([
      [VM, false],
      ['vm-0000000000b2', false],
    ]);
    expect(t.sub.paused).toBe(false);
  });

  test('暂停期间新连上的先暂停；断开的不再发', async () => {
    const t = setup();
    await t.sub.connected(VM);
    t.sub.onPending(PAUSE_BYTES + 1);
    await t.sub.connected('vm-0000000000b2');
    expect(t.flows).toEqual([
      [VM, true],
      ['vm-0000000000b2', true],
    ]);
    t.sub.disconnected(VM);
    t.sub.onPending(0);
    expect(t.flows.slice(2)).toEqual([['vm-0000000000b2', false]]);
  });

  test('写入真的积压时由 writer 的 onPending 触发', async () => {
    const t = setup();
    await t.sub.connected(VM);
    const big = 'x'.repeat(PAUSE_BYTES + 1024);
    t.event('s1', 1, { type: 'user', text: big });
    expect(t.flows).toEqual([[VM, true]]);
    await t.writer.flush();
    expect(t.flows).toEqual([
      [VM, true],
      [VM, false],
    ]);
  });
});
