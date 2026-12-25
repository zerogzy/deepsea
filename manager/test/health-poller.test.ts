// 单元测试：管理端的健康轮询、三个标记和告警（p2-manager 任务 12.6，design.md 决策 13），告警的存取和后台接口。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, FAKE_CLOCK_START, makeTempDir } from '../../packages/test-kit/src/index.ts';
import type { FakeClock } from '../../packages/test-kit/src/index.ts';
import type { AgentHealth, HealthAuth } from '@deepsea/protocol';
import { accountKey, HEALTH_POLL_INTERVAL_MS, HealthPoller } from '../src/agent-ops/health.ts';
import { ALERT_LIST_LIMIT, ALERT_MESSAGES, alertRoutes } from '../src/admin/api-alerts.ts';
import type { ApiRequest, ApiResponse, Route } from '../src/admin/http.ts';
import { createLogger } from '../src/log.ts';
import { openStore } from '../src/store/index.ts';
import type { Store, VmState } from '../src/store/index.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

const EMPTY: AgentHealth = {
  claudeVersion: null,
  auth: null,
  disk: null,
  memory: null,
  connectors: null,
  connectorsCheckedAt: null,
  quota: null,
  quotaError: null,
  quotaCheckedAt: null,
  agentVersion: null,
  lastUpgrade: null,
};

function auth(over: Partial<HealthAuth> = {}): HealthAuth {
  return {
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'deepsea-test@example.invalid',
    orgId: 'org-1',
    orgName: 'DeepSea Test Org',
    subscriptionType: 'max',
    planTier: 'max_5x',
    loginExpiresAt: null,
    ...over,
  };
}

type Reply = { ok: true; result: AgentHealth } | { ok: false; error: 'timeout' } | Promise<{ ok: true; result: AgentHealth }>;

function setup() {
  const store = openStore(path.join(makeTempDir('health-unit'), 'deepsea.db'));
  opened.push(store);
  const clock: FakeClock = createFakeClock();
  const logs: string[] = [];
  const poller = new HealthPoller({ store, clock, logger: createLogger((l) => logs.push(l)) });
  const calls: Array<{ vmId: string; method: string; timeoutMs: number }> = [];
  let reply: (vmId: string) => Reply = () => ({ ok: true, result: EMPTY });
  poller.attach((async (vmId: string, method: string, _p: unknown, o: { timeoutMs: number }) => {
    calls.push({ vmId, method, timeoutMs: o.timeoutMs });
    return reply(vmId);
  }) as never);
  let n = 0;
  const vm = (state: VmState, extra: Partial<Parameters<Store['vms']['update']>[1]> = {}): string => {
    n++;
    const id = `vm-00000000000${n.toString(16)}`;
    store.vms.insert({ id, name: `vm-${n}`, cpuCount: 1, memoryMib: 1024, diskGib: 16, state, agentTokenHash: null, createdAt: n });
    store.vms.update(id, extra);
    return id;
  };
  return {
    store,
    clock,
    logs,
    poller,
    calls,
    vm,
    setReply: (f: (vmId: string) => Reply) => {
      reply = f;
    },
  };
}

const alertsOf = (store: Store) => store.alerts.list({ limit: 100 });

describe('计时', () => {
  test('连上 60 秒后取第一次，之后每 60 秒一次；断开后不再取', async () => {
    const { poller, clock, calls, vm } = setup();
    const id = vm('ready');
    poller.connected(id);
    await clock.advanceAsync(HEALTH_POLL_INTERVAL_MS - 1);
    expect(calls).toHaveLength(0);
    await clock.advanceAsync(1);
    expect(calls).toEqual([{ vmId: id, method: 'agent.health', timeoutMs: 30_000 }]);
    await clock.advanceAsync(2 * HEALTH_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(3);
    poller.disconnected(id);
    await clock.advanceAsync(5 * HEALTH_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(3);
    expect(clock.pending()).toBe(0);
  });

  test('上一次还没回来时这一次跳过；重连时重新从 60 秒算起', async () => {
    const { poller, clock, calls, vm, setReply } = setup();
    const id = vm('ready');
    let release: () => void = () => {};
    setReply(() => new Promise((r) => (release = () => r({ ok: true, result: EMPTY }))));
    poller.connected(id);
    await clock.advanceAsync(3 * HEALTH_POLL_INTERVAL_MS);
    expect(calls).toHaveLength(1);
    release();
    await clock.advanceAsync(0);
    setReply(() => ({ ok: true, result: EMPTY }));
    poller.connected(id);
    await clock.advanceAsync(HEALTH_POLL_INTERVAL_MS - 1);
    expect(calls).toHaveLength(1);
    await clock.advanceAsync(1);
    expect(calls).toHaveLength(2);
    poller.close();
    expect(clock.pending()).toBe(0);
  });

  test('pollNow 立即取；正在取时等它结束后再取一次', async () => {
    const { poller, calls, vm, setReply, store } = setup();
    const id = vm('assigned', { loginInvalid: false });
    let release: () => void = () => {};
    setReply(() => new Promise((r) => (release = () => r({ ok: true, result: { ...EMPTY, auth: auth({ loggedIn: false, email: null, orgId: null }) } }))));
    const first = poller.pollNow(id);
    setReply(() => ({ ok: true, result: { ...EMPTY, auth: auth() } }));
    const second = poller.pollNow(id);
    expect(calls).toHaveLength(1);
    release();
    await Promise.all([first, second]);
    expect(calls).toHaveLength(2);
    // 后一次的结果为准
    expect(store.vms.get(id)!.loginInvalid).toBe(false);
  });

  test('取失败只记日志，不改数据库', async () => {
    const { poller, vm, setReply, store, logs } = setup();
    const id = vm('ready');
    setReply(() => ({ ok: false, error: 'timeout' }));
    await poller.pollNow(id);
    expect(store.vms.get(id)!.health).toBeNull();
    expect(logs.some((l) => l.includes('"health_poll_failed"') && l.includes('timeout'))).toBe(true);
  });
});

describe('存储和 loginInvalid', () => {
  test('存下健康信息和时间；日志里没有账号信息', async () => {
    const { poller, vm, setReply, store, logs } = setup();
    const id = vm('ready');
    const h = { ...EMPTY, claudeVersion: '2.1.330 (Claude Code)', auth: auth() };
    setReply(() => ({ ok: true, result: h }));
    await poller.pollNow(id);
    expect(store.vms.get(id)).toMatchObject({ health: h, healthAt: FAKE_CLOCK_START });
    expect(logs.join('\n')).not.toContain('deepsea-test@example.invalid');
    expect(logs.join('\n')).not.toContain('DeepSea Test Org');
  });

  test('ready、assigned 且 loggedIn 为 false：标上，只告警一次；又是 true 时去掉', () => {
    const { poller, vm, store } = setup();
    for (const state of ['ready', 'assigned'] as const) {
      const id = vm(state, state === 'assigned' ? {} : {});
      const out = { ...EMPTY, auth: auth({ loggedIn: false, email: null, orgId: null }) };
      poller.apply(id, out);
      poller.apply(id, out);
      expect(store.vms.get(id)!.loginInvalid, state).toBe(true);
      expect(store.vms.get(id)!.state, state).toBe(state);
      expect(alertsOf(store).filter((a) => a.vmId === id && a.kind === 'login_invalid'), state).toHaveLength(1);
      poller.apply(id, { ...EMPTY, auth: auth() });
      expect(store.vms.get(id)!.loginInvalid, state).toBe(false);
    }
  });

  test('awaiting_auth 的 VM 不标；auth 为 null 时不动', () => {
    const { poller, vm, store } = setup();
    const a = vm('awaiting_auth');
    poller.apply(a, { ...EMPTY, auth: auth({ loggedIn: false }) });
    expect(store.vms.get(a)!.loginInvalid).toBe(false);
    const b = vm('ready', { loginInvalid: true });
    poller.apply(b, EMPTY);
    expect(store.vms.get(b)!.loginInvalid).toBe(true);
    expect(alertsOf(store)).toEqual([]);
  });

  test('已销毁的不更新；正在销毁的只存健康信息，不告警', () => {
    const { poller, vm, store } = setup();
    const gone = vm('destroyed');
    poller.apply(gone, { ...EMPTY, auth: auth({ loggedIn: false }) });
    expect(store.vms.get(gone)!.health).toBeNull();
    const going = vm('assigned', { destroying: true });
    poller.apply(going, { ...EMPTY, auth: auth({ loggedIn: false }), connectors: ['claude.ai A'] });
    expect(store.vms.get(going)!.health).not.toBeNull();
    expect(alertsOf(store)).toEqual([]);
  });
});

describe('connectors', () => {
  test('列表不为空时存下并告警；同一个列表不再告警，变了再告警；为空时清掉；null 不动', () => {
    const { poller, vm, store } = setup();
    const id = vm('assigned');
    store.vms.update(id, {});
    poller.apply(id, { ...EMPTY, connectors: ['claude.ai A'] });
    poller.apply(id, { ...EMPTY, connectors: ['claude.ai A'] });
    expect(store.vms.get(id)!.connectors).toEqual(['claude.ai A']);
    expect(alertsOf(store).filter((a) => a.kind === 'connectors')).toHaveLength(1);
    poller.apply(id, { ...EMPTY, connectors: null });
    expect(store.vms.get(id)!.connectors).toEqual(['claude.ai A']);
    poller.apply(id, { ...EMPTY, connectors: ['claude.ai A', 'claude.ai B'] });
    const list = alertsOf(store).filter((a) => a.kind === 'connectors');
    expect(list).toHaveLength(2);
    expect(list[0]!.detail).toEqual({ names: ['claude.ai A', 'claude.ai B'] });
    poller.apply(id, { ...EMPTY, connectors: [] });
    expect(store.vms.get(id)!.connectors).toBeNull();
  });
});

describe('duplicateAccount', () => {
  test('accountKey：orgId 和 email 转小写，缺一项为 null', () => {
    expect(accountKey({ auth: { orgId: 'Org', email: 'A@B' } })).toBe('org\na@b');
    expect(accountKey({ auth: { orgId: 'Org', email: null } })).toBeNull();
    expect(accountKey({ auth: null })).toBeNull();
    expect(accountKey(null)).toBeNull();
    expect(accountKey('x')).toBeNull();
  });

  test('同一个账号（大小写不同）的两台都标上，告警一条；第三台加入再告警；不同账号、已销毁的不算', () => {
    const { poller, vm, store } = setup();
    const a = vm('assigned');
    const b = vm('ready');
    const c = vm('ready');
    const gone = vm('destroyed');
    store.vms.update(gone, { health: { ...EMPTY, auth: auth() } });
    poller.apply(a, { ...EMPTY, auth: auth() });
    expect(store.vms.get(a)!.duplicateAccount).toBe(false);
    poller.apply(b, { ...EMPTY, auth: auth({ email: 'DEEPSEA-TEST@example.invalid', orgId: 'ORG-1' }) });
    expect(store.vms.get(a)!.duplicateAccount).toBe(true);
    expect(store.vms.get(b)!.duplicateAccount).toBe(true);
    let dups = alertsOf(store).filter((x) => x.kind === 'duplicate_account');
    expect(dups).toHaveLength(1);
    expect(dups[0]!.vmId).toBe(b);
    expect(dups[0]!.detail).toEqual({ vmIds: [a, b] });
    expect(store.vms.get(gone)!.duplicateAccount).toBe(false);
    // 再来一次不再告警
    poller.apply(b, { ...EMPTY, auth: auth() });
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(1);
    poller.apply(c, { ...EMPTY, auth: auth() });
    dups = alertsOf(store).filter((x) => x.kind === 'duplicate_account');
    expect(dups).toHaveLength(2);
    expect(dups[0]!.detail).toEqual({ vmIds: [a, b, c] });
    // b 换了账号：b 去掉，a、c 仍然重复，不新告警
    poller.apply(b, { ...EMPTY, auth: auth({ email: 'other@example.invalid' }) });
    expect(store.vms.get(b)!.duplicateAccount).toBe(false);
    expect(store.vms.get(a)!.duplicateAccount).toBe(true);
    expect(store.vms.get(c)!.duplicateAccount).toBe(true);
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(2);
  });

  // 第 1 轮审查 B11：取不到 auth 的那次沿用上次的账号，不去掉标记、恢复后也不再告警
  test('某次 auth 为 null：两台仍然标着，恢复后不再告警；auth 有但缺 email 时去掉', () => {
    const { poller, vm, store } = setup();
    const a = vm('assigned');
    const b = vm('ready');
    poller.apply(a, { ...EMPTY, auth: auth() });
    poller.apply(b, { ...EMPTY, auth: auth() });
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(1);
    poller.apply(b, EMPTY);
    expect(store.vms.get(b)!.health).toEqual(EMPTY);
    expect(store.vms.get(a)!.duplicateAccount).toBe(true);
    expect(store.vms.get(b)!.duplicateAccount).toBe(true);
    poller.apply(b, { ...EMPTY, auth: auth() });
    expect(store.vms.get(b)!.duplicateAccount).toBe(true);
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(1);
    // 连续两次 null 也沿用
    poller.apply(a, EMPTY);
    poller.apply(a, EMPTY);
    expect(store.vms.get(a)!.duplicateAccount).toBe(true);
    poller.apply(a, { ...EMPTY, auth: auth() });
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(1);
    // 没登录（auth 有、email 为 null）：键清空，两台都去掉
    poller.apply(b, { ...EMPTY, auth: auth({ loggedIn: false, email: null, orgId: null }) });
    expect(store.vms.get(a)!.duplicateAccount).toBe(false);
    expect(store.vms.get(b)!.duplicateAccount).toBe(false);
    poller.apply(b, EMPTY);
    expect(store.vms.get(a)!.duplicateAccount).toBe(false);
  });

  // 第 1 轮审查 B11：销毁一台后剩下的那台不再标着
  test('recomputeDuplicates：销毁后重算，剩下的那台去掉；不新告警', () => {
    const { poller, vm, store } = setup();
    const a = vm('assigned');
    const b = vm('ready');
    poller.apply(a, { ...EMPTY, auth: auth() });
    poller.apply(b, { ...EMPTY, auth: auth() });
    store.vms.update(b, { state: 'destroyed' });
    poller.recomputeDuplicates();
    expect(store.vms.get(a)!.duplicateAccount).toBe(false);
    expect(alertsOf(store).filter((x) => x.kind === 'duplicate_account')).toHaveLength(1);
  });
});

describe('告警的存取和接口', () => {
  function call(routes: Route[], method: string, p: string, query = ''): ApiResponse | Promise<ApiResponse> {
    for (const r of routes) {
      if (r.method !== method) continue;
      const names: string[] = [];
      const re = new RegExp(`^${r.pattern.replace(/:([a-z]+)/g, (_m, n: string) => (names.push(n), '([^/]+)'))}$`);
      const m = re.exec(p);
      if (m === null) continue;
      const params = Object.fromEntries(names.map((n, i) => [n, decodeURIComponent(m[i + 1]!)]));
      const req: ApiRequest = { method, path: p, params, query: new URLSearchParams(query), body: undefined, admin: { adminId: 1 } as never };
      return r.handler(req);
    }
    throw new Error('no route');
  }

  test('GET 新的在前，带提示和 VM 名字；unresolved=1 只列未处理的；POST resolve 幂等，没有的 404', async () => {
    const { store, clock, vm } = setup();
    const id = vm('assigned');
    const routes = alertRoutes({ store, clock, logger: createLogger(() => {}) });
    const a1 = store.alerts.insert({ at: 10, kind: 'login_invalid', vmId: id, subAccountId: 3, source: null, detail: null });
    const a2 = store.alerts.insert({ at: 20, kind: 'connectors', vmId: id, subAccountId: null, source: null, detail: { names: ['claude.ai A'] } });
    let res = (await call(routes, 'GET', '/admin/api/alerts')) as ApiResponse;
    expect(res.status).toBe(200);
    const body = res.body as { alerts: Array<Record<string, unknown>> };
    expect(body.alerts.map((a) => a.id)).toEqual([a2.id, a1.id]);
    expect(body.alerts[0]).toEqual({
      id: a2.id,
      at: new Date(20).toISOString(),
      kind: 'connectors',
      vmId: id,
      vmName: 'vm-1',
      subAccountId: null,
      source: null,
      detail: { names: ['claude.ai A'] },
      message: ALERT_MESSAGES.connectors,
      resolvedAt: null,
    });
    expect(ALERT_MESSAGES.connectors).toBe('这个订阅账号接了 claude.ai 连接器，子账号能用到，请到 claude.ai 断开');
    res = (await call(routes, 'POST', `/admin/api/alerts/${a1.id}/resolve`)) as ApiResponse;
    expect(res).toMatchObject({ status: 200, body: {} });
    expect(store.alerts.get(a1.id)!.resolvedAt).toBe(FAKE_CLOCK_START);
    clock.advance(5);
    res = (await call(routes, 'POST', `/admin/api/alerts/${a1.id}/resolve`)) as ApiResponse;
    expect(res.status).toBe(200);
    expect(store.alerts.get(a1.id)!.resolvedAt).toBe(FAKE_CLOCK_START);
    res = (await call(routes, 'GET', '/admin/api/alerts', 'unresolved=1')) as ApiResponse;
    expect((res.body as { alerts: Array<{ id: number }> }).alerts.map((a) => a.id)).toEqual([a2.id]);
    for (const bad of ['999', '0', 'abc', '1e3', '01', '9'.repeat(20)]) {
      res = (await call(routes, 'POST', `/admin/api/alerts/${bad}/resolve`)) as ApiResponse;
      expect(res.status, bad).toBe(404);
    }
  });

  test('列表最多 ALERT_LIST_LIMIT 条', async () => {
    const { store, clock } = setup();
    // 放进一个事务：逐条自动提交时每条一次落盘，CI 的磁盘上 503 条要将近 5 秒
    store.transaction(() => {
      for (let i = 0; i < ALERT_LIST_LIMIT + 3; i++) store.alerts.insert({ at: i, kind: 'login_invalid', vmId: null, subAccountId: null, source: null, detail: null });
    });
    const res = (await call(alertRoutes({ store, clock, logger: createLogger(() => {}) }), 'GET', '/admin/api/alerts')) as ApiResponse;
    const list = (res.body as { alerts: Array<{ at: string; vmName: unknown }> }).alerts;
    expect(list).toHaveLength(ALERT_LIST_LIMIT);
    expect(list[0]!.at).toBe(new Date(ALERT_LIST_LIMIT + 2).toISOString());
    expect(list[0]!.vmName).toBeNull();
  });
});
