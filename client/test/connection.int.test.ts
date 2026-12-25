// 登录和连接管理（p1c design.md 决策 3；p2-manager design.md 决策 16、17）：ConnectionManager 连测试管理端
// （真实的子账号 API 和使用端入口），中转端用 connectAgent 的原始连接（默认替测试回掉管理端的请求）。
// 规格场景的界面层、集成层测试在 scenarios/desktop-client/；这里测 ConnectionManager 自己的细节。
import { afterEach, describe, expect, test } from 'vitest';
import { AccountApiError, accountApi } from '../../packages/client-core/src/index.ts';
import type { ClientStatus } from '../../packages/client-core/src/index.ts';
import { startTestManager } from '../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../packages/test-kit/src/index.ts';
import { CONNECTION_STATE_TEXT, isGatewayUrl, nextConnectionState, trustedCa } from '../src/main/agent-remote.ts';
import type { ConnectionState } from '../src/main/agent-remote.ts';
import type { AuthStore, AuthToSave, SavedAuth } from '../src/main/auth-store.ts';
import { ConnectionManager, loginFailureText, SAVED_CA_LABEL, TLS_STATE_SUFFIX } from '../src/main/connection.ts';
import type { AccountApiLike, ConnectionManagerOptions, ConnectionView } from '../src/main/connection.ts';

const PASSWORD = 'deepsea-test-pass-1';
const NEW_PASSWORD = 'deepsea-test-pass-2';
const FAST = { backoff: { initialMs: 20, maxMs: 100, jitter: 0 } };

let tm: TestManager | undefined;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  await tm?.stop();
  tm = undefined;
});

/** 内存里的 AuthStore，记下每次调用。 */
function memoryStore(initial: SavedAuth | null = null): AuthStore & { saved: AuthToSave[]; cleared: number; current: SavedAuth | null } {
  const s = {
    saved: [] as AuthToSave[],
    cleared: 0,
    current: initial,
    load: () => s.current,
    save: (a: AuthToSave) => {
      s.saved.push(a);
      s.current = { url: a.url, caPem: a.caPem, username: a.username, refreshToken: a.refreshToken, expiresAt: a.expiresAt };
      return { tokenSaved: true };
    },
    clearToken: () => {
      s.cleared++;
      if (s.current !== null) s.current = { ...s.current, refreshToken: null, expiresAt: null };
    },
  };
  return s;
}

/** 记下每个子账号 API 的调用次数，照常转给真的 account-api。 */
function countingApi(): AccountApiLike & { calls: Record<string, number> } {
  const calls: Record<string, number> = { login: 0, ticket: 0, logout: 0, changePassword: 0 };
  return {
    calls,
    login: (...a) => (calls.login!++, accountApi.login(...a)),
    ticket: (...a) => (calls.ticket!++, accountApi.ticket(...a)),
    logout: (...a) => (calls.logout!++, accountApi.logout(...a)),
    changePassword: (...a) => (calls.changePassword!++, accountApi.changePassword(...a)),
  };
}

function manager(store: AuthStore, extra: Partial<ConnectionManagerOptions> = {}): { m: ConnectionManager; views: ConnectionView[]; secrets: string[] } {
  const secrets: string[] = [];
  const m = new ConnectionManager({ store, clientOptions: FAST, addSecret: (s) => secrets.push(s), ...extra });
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  cleanups.push(() => m.close());
  return { m, views, secrets };
}

async function until(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 测试管理端，子账号 alice；withVm 时给她分配一台就绪、中转端在线的 vm-a。 */
async function setup(withVm = true): Promise<{ tm: TestManager; subId: number; vmId: string | null }> {
  tm = await startTestManager();
  const subId = await tm.createSubAccount('alice', PASSWORD);
  if (!withVm) return { tm, subId, vmId: null };
  const { vmId, agentToken } = await tm.createVm('vm-a');
  tm.markReady(vmId);
  const r = await tm.assign(vmId, subId);
  expect(r.status, `分配：${r.text}`).toBe(200);
  await tm.connectAgent(agentToken);
  return { tm, subId, vmId };
}

describe('isGatewayUrl、trustedCa', () => {
  test('只接受 wss:// 开头、能解析、不带用户名密码的地址', () => {
    expect(isGatewayUrl('wss://localhost:443/client')).toBe(true);
    for (const u of ['ws://localhost/client', 'https://localhost/client', 'WSS://localhost/client', ' wss://x/', 'wss://', 'wss://user:pw@host/client', '']) {
      expect(isGatewayUrl(u)).toBe(false);
    }
  });

  test('没给 CA 时用 Node 自带的根证书，给了就用它', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nDEEPSEA\n-----END CERTIFICATE-----\n';
    expect(trustedCa(pem)).toBe(pem);
    const roots = trustedCa(null);
    expect(roots).toContain('-----BEGIN CERTIFICATE-----');
    expect(roots.split('-----BEGIN CERTIFICATE-----').length).toBeGreaterThan(10);
  });
});

describe('nextConnectionState', () => {
  const cases: Array<[ConnectionState, ClientStatus, ConnectionState]> = [
    ['connecting', { type: 'connected', reconnect: false }, 'connected'],
    ['connected', { type: 'disconnected', code: 1006 }, 'reconnecting'],
    ['connecting', { type: 'connect_error', reason: 'network' }, 'reconnecting'],
    ['reconnecting', { type: 'reconnect_scheduled', delayMs: 10, attempt: 2 }, 'reconnecting'],
    ['reconnecting', { type: 'connected', reconnect: true }, 'connected'],
    ['connected', { type: 'agent_status', online: false }, 'agent_offline'],
    ['agent_offline', { type: 'agent_status', online: true }, 'connected'],
    ['reconnecting', { type: 'agent_status', online: true }, 'reconnecting'],
    ['connected', { type: 'auth_failed', status: 401 }, 'auth_failed'],
    ['closed', { type: 'connected', reconnect: false }, 'closed'],
    // 停止重连的两种由 ConnectionManager 换页处理，这里不改状态
    ['connected', { type: 'closed_by_manager', code: 4002 }, 'connected'],
    ['reconnecting', { type: 'token_unavailable', reason: 'no_vm' }, 'reconnecting'],
  ];
  test.each(cases)('%s + %j → %s', (from, status, to) => {
    expect(nextConnectionState(from, status)).toBe(to);
  });

  test('每个状态都有界面文字，和规格原文一致', () => {
    expect(CONNECTION_STATE_TEXT.connected).toBe('已连接');
    expect(CONNECTION_STATE_TEXT.reconnecting).toBe('连接断开，正在重连');
    expect(CONNECTION_STATE_TEXT.agent_offline).toBe('VM 离线');
  });
});

describe('loginFailureText', () => {
  test('按决策 17 的表给提示；423 的分钟数向上取整', () => {
    expect(loginFailureText({ status: 401, error: 'bad_credentials' })).toBe('用户名或密码不对');
    expect(loginFailureText({ status: 423, error: 'locked', retryAfterSec: 600 })).toBe('尝试次数过多，请 10 分钟后再试');
    expect(loginFailureText({ status: 423, error: 'locked', retryAfterSec: 601 })).toBe('尝试次数过多，请 11 分钟后再试');
    expect(loginFailureText({ status: 423, error: 'locked', retryAfterSec: 1 })).toBe('尝试次数过多，请 1 分钟后再试');
    expect(loginFailureText({ status: 403, error: 'disabled' })).toBe('账号已停用');
    expect(loginFailureText({ status: 429, error: 'too_many_attempts', retryAfterSec: 6 })).toBe('尝试太频繁，请稍后再试');
    expect(loginFailureText({ status: 503, error: 'busy' })).toBe('管理端忙，请稍后再试');
    expect(loginFailureText({ kind: 'tls' })).toBe('证书校验失败');
    expect(loginFailureText({ kind: 'network' })).toBe('连不上管理端');
    expect(loginFailureText({ kind: 'bad_url' })).toBe('地址必须以 wss:// 开头');
  });

  test('没列到的情况是固定的"登录失败"，不带管理端回的错误码以外的东西', () => {
    expect(loginFailureText({ status: 500, error: 'internal' })).toBe('登录失败');
    expect(loginFailureText({ status: 423, error: 'locked' })).toBe('尝试次数过多，请稍后再试');
    expect(loginFailureText({ kind: 'bad_response' })).toBe('登录失败');
  });
});

describe('ConnectionManager / 登录', () => {
  test('没有保存的登录信息：显示登录页，不连接', async () => {
    const { m, views } = manager(memoryStore());
    m.start();
    expect(views.at(-1)).toMatchObject({ phase: 'login', url: '', username: '', caLabel: null, error: null, vmName: null });
    expect(m.client).toBeNull();
  });

  test('密码不对什么也不保存，登录页带提示；对了才保存并进主界面', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    const { m, views } = manager(store);
    m.start();
    m.setCa('C:\\deepsea-test\\ca.pem', tm.ca);
    expect(await m.login(tm.clientUrl, 'alice', 'deepsea-test-wrong-pass')).toEqual({ ok: false, error: '用户名或密码不对' });
    expect(store.saved).toEqual([]);
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: '用户名或密码不对', caLabel: 'C:\\deepsea-test\\ca.pem' });
    expect(m.client).toBeNull();

    expect(await m.login(tm.clientUrl, 'alice', PASSWORD)).toEqual({ ok: true });
    expect(store.saved).toHaveLength(1);
    expect(store.saved[0]).toMatchObject({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', expiresAt: expect.any(String) });
    expect(store.saved[0]!.refreshToken).toMatch(/^deepsea_rt_/);
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    expect(views.at(-1)).toMatchObject({ phase: 'main', error: null, stateText: '已连接', vmName: 'vm-a' });
  });

  test('界面数据里没有密码、凭据和票据；它们都登记给了日志脱敏层', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    const { m, views, secrets } = manager(store);
    m.start();
    m.setCa('ca.pem', tm.ca);
    await m.login(tm.clientUrl, 'alice', PASSWORD);
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    const refresh = store.saved[0]!.refreshToken;
    const all = JSON.stringify(views);
    expect(all).not.toContain(PASSWORD);
    expect(all).not.toContain(refresh);
    expect(all).not.toMatch(/deepsea_(rt|tk)_/);
    expect(secrets).toContain(PASSWORD);
    expect(secrets).toContain(refresh);
    expect(secrets.some((s) => s.startsWith('deepsea_tk_'))).toBe(true);
  });

  test('票据过了有效期再过宽限时间，从脱敏层的精确替换集合里移除；没过期的不移除（第 1 轮审查 D5）', async () => {
    const { tm } = await setup();
    const GRACE_MS = 200;
    for (const expiresInMs of [60_000, 30]) {
      const api = countingApi();
      const tickets: string[] = [];
      let issuedAt = 0;
      api.ticket = async (ep, refresh) => {
        api.calls.ticket!++;
        const r = await accountApi.ticket(ep, refresh);
        if (!r.ok) return r;
        tickets.push(r.ticket);
        issuedAt = Date.now();
        return { ...r, expiresInMs };
      };
      const removed: string[] = [];
      let removedAt = 0;
      const remove = (s: string): void => {
        removed.push(s);
        removedAt = Date.now();
      };
      const { m, views, secrets } = manager(memoryStore(), { accountApi: api, removeSecret: remove, ticketSecretGraceMs: GRACE_MS });
      m.start();
      m.setCa('ca.pem', tm.ca);
      await m.login(tm.clientUrl, 'alice', PASSWORD);
      await until(() => views.at(-1)?.state === 'connected', 'connected');
      expect(tickets).toHaveLength(1);
      expect(secrets).toContain(tickets[0]);
      if (expiresInMs === 30) {
        await until(() => removed.length > 0, 'expired ticket removed', 3000);
        expect(removed).toEqual([tickets[0]]);
        // 有效期 30 毫秒加宽限 GRACE_MS：不早于宽限时间（比有效期加宽限少 30 毫秒，容得下 Date.now 取整）
        expect(removedAt - issuedAt).toBeGreaterThanOrEqual(GRACE_MS);
      } else {
        // 有效期 60 秒：多等一会儿仍不移除
        await new Promise((r) => setTimeout(r, 300));
        expect(removed).toEqual([]);
      }
      await m.logout();
    }
  });

  test('地址的路径为空或 / 时补成 /client', async () => {
    const { tm } = await setup();
    for (const suffix of ['', '/']) {
      const store = memoryStore();
      const { m } = manager(store);
      m.start();
      m.setCa('ca.pem', tm.ca);
      const bare = tm.clientUrl.replace(/\/client$/, '') + suffix;
      expect(await m.login(bare, 'alice', PASSWORD)).toEqual({ ok: true });
      expect(store.saved[0]!.url).toBe(tm.clientUrl);
      await m.logout();
    }
  });

  test('地址不是 wss://：不发请求，提示地址必须以 wss:// 开头', async () => {
    const { tm } = await setup();
    const api = countingApi();
    const { m } = manager(memoryStore(), { accountApi: api });
    m.start();
    for (const url of [tm.clientUrl.replace('wss://', 'ws://'), tm.clientUrl.replace('wss://', 'https://')]) {
      expect(await m.login(url, 'alice', PASSWORD)).toEqual({ ok: false, error: '地址必须以 wss:// 开头' });
    }
    expect(api.calls.login).toBe(0);
  });

  test('没给 CA（用系统根证书）登录测试管理端：证书校验失败，不保存', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    const { m } = manager(store);
    m.start();
    expect(await m.login(tm.clientUrl, 'alice', PASSWORD)).toEqual({ ok: false, error: '证书校验失败' });
    expect(store.saved).toEqual([]);
  });

  test('CA 不是 PEM 证书：证书校验失败，不保存，不连接', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    const { m } = manager(store);
    m.start();
    m.setCa('ca.pem', 'deepsea-test-not-a-certificate');
    expect(await m.login(tm.clientUrl, 'alice', PASSWORD)).toEqual({ ok: false, error: '证书校验失败' });
    expect(store.saved).toEqual([]);
    expect(m.client).toBeNull();
  });

  test('管理端不在（端口上没有服务）：连不上管理端，不保存', async () => {
    const { tm: t } = await setup();
    const url = t.clientUrl;
    const ca = t.ca;
    await t.stop();
    tm = undefined;
    const store = memoryStore();
    const { m } = manager(store);
    m.start();
    m.setCa('ca.pem', ca);
    expect(await m.login(url, 'alice', PASSWORD)).toEqual({ ok: false, error: '连不上管理端' });
    expect(store.saved).toEqual([]);
    expect(m.client).toBeNull();
  });

  test('登录信息存不下：不连接，留在登录页并提示，提示里没有凭据', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    store.save = () => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    };
    const { m, views } = manager(store);
    m.start();
    m.setCa('ca.pem', tm.ca);
    const r = await m.login(tm.clientUrl, 'alice', PASSWORD);
    expect(r).toEqual({ ok: false, error: '登录信息保存失败（ENOSPC），请检查数据目录' });
    expect(m.client).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: r.ok ? null : r.error });
    expect(JSON.stringify(views)).not.toMatch(/deepsea_rt_/);
  });
});

describe('ConnectionManager / 保存的凭据', () => {
  test('有保存的凭据：自动连接，先进主界面再变成已连接，标题用的 VM 名在 view 里', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const { m, views } = manager(memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' }));
    m.start();
    expect(views[0]).toMatchObject({ phase: 'main', state: 'connecting', caLabel: SAVED_CA_LABEL, username: 'alice' });
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    expect(views.at(-1)?.vmName).toBe('vm-a');
  });

  test('保存的凭据被作废：删掉，回登录页提示"登录已失效，请重新登录"，地址和用户名留着', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    await accountApi.logout({ base: tm.clientApiBase, ca: tm.ca }, refreshToken);
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store);
    m.start();
    await until(() => views.at(-1)?.phase === 'login', 'back to login');
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: '登录已失效，请重新登录', url: tm.clientUrl, username: 'alice' });
    expect(store.cleared).toBe(1);
    expect(store.current?.refreshToken).toBeNull();
    expect(m.client).toBeNull();
  });

  test('握手回 401（票据不被接受）：换一张新票据再试一次；再试成功就连上，不删凭据', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const api = countingApi();
    let first = true;
    api.ticket = async (ep, refresh) => {
      api.calls.ticket!++;
      const r = await accountApi.ticket(ep, refresh);
      if (first && r.ok) {
        first = false;
        return { ...r, ticket: 'deepsea_tk_not-accepted' };
      }
      return r;
    };
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    await until(() => views.at(-1)?.state === 'connected', 'connected after one retry');
    expect(api.calls.ticket).toBe(2);
    expect(store.cleared).toBe(0);
    expect(views.some((v) => v.phase === 'login')).toBe(false);
  });

  test('握手连着两次回 401：当作登录失效，删掉凭据回登录页', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const api = countingApi();
    api.ticket = async () => {
      api.calls.ticket!++;
      return { ok: true, ticket: 'deepsea_tk_not-accepted', expiresInMs: 60_000, vm: { name: 'vm-a' } };
    };
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    await until(() => views.at(-1)?.phase === 'login', 'back to login');
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: '登录已失效，请重新登录', url: tm.clientUrl, username: 'alice' });
    expect(api.calls.ticket).toBe(2);
    expect(store.cleared).toBe(1);
    expect(m.client).toBeNull();
  });

  test('换票据回 403 disabled：删掉凭据回登录页，提示"账号已停用"', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const api = countingApi();
    api.ticket = async () => {
      api.calls.ticket!++;
      return { ok: false, status: 403, error: 'disabled' };
    };
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    await until(() => views.at(-1)?.phase === 'login', 'back to login');
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: '账号已停用' });
    expect(store.cleared).toBe(1);
  });

  test('换票据时管理端出错（500）：当作暂时连不上，照常重连，不删凭据', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const api = countingApi();
    let failures = 2;
    api.ticket = async (ep, refresh) => {
      api.calls.ticket!++;
      if (failures-- > 0) return { ok: false, status: 500, error: 'internal' };
      return accountApi.ticket(ep, refresh);
    };
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    await until(() => views.at(-1)?.state === 'connected', 'connected after retries');
    expect(api.calls.ticket).toBe(3);
    expect(store.cleared).toBe(0);
    expect(views.some((v) => v.phase === 'login')).toBe(false);
  });

  test('换票据先证书校验失败、再回 500：状态文字先带"（证书校验失败）"，管理端回了错误就去掉（p3b-vm-access 决策 11）', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const api = countingApi();
    const plan: Array<'tls' | 500> = ['tls', 500];
    api.ticket = async (ep, refresh) => {
      api.calls.ticket!++;
      const step = plan.shift();
      if (step === 'tls') throw new AccountApiError('tls', 'deepsea-test tls');
      if (step === 500) return { ok: false, status: 500, error: 'internal' };
      return accountApi.ticket(ep, refresh);
    };
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    await until(() => views.at(-1)?.state === 'connected', 'connected after retries');
    const texts = views.map((v) => v.stateText);
    const tlsAt = texts.findIndex((t) => t.includes(TLS_STATE_SUFFIX));
    expect(tlsAt, '证书校验失败时状态文字带说明').toBeGreaterThanOrEqual(0);
    // 第二次换票据回 500（连上之前）：这一刻起状态文字里已经没有说明
    expect(api.calls.ticket).toBe(3);
    const cleared = views.findIndex((v, i) => i > tlsAt && !v.stateText.includes(TLS_STATE_SUFFIX));
    expect(cleared, '换票据回了错误后说明消失').toBeGreaterThan(tlsAt);
    expect(views[cleared]!.state, '说明是在连上之前去掉的').not.toBe('connected');
    expect(store.cleared).toBe(0);
  });

  test('保存的地址不合格（路径不是 /client、带查询串、不是 wss://）：回登录页，不连接，不换票据（第 1 轮审查 D6）', async () => {
    for (const url of ['wss://localhost:1/other', 'wss://localhost:1/client?x=1', 'ws://localhost:1/client', 'not a url']) {
      const api = countingApi();
      const { m, views } = manager(memoryStore({ url, caPem: null, username: 'alice', refreshToken: 'deepsea_rt_fake-saved', expiresAt: '2099-01-01T00:00:00.000Z' }), { accountApi: api });
      m.start();
      expect(views.at(-1), url).toMatchObject({ phase: 'login', url, username: 'alice', error: '地址必须以 wss:// 开头' });
      expect(m.client, url).toBeNull();
      await new Promise((r) => setTimeout(r, 100));
      expect(api.calls.ticket, url).toBe(0);
      expect(views.some((v) => v.phase !== 'login'), url).toBe(false);
    }
  });

  test('保存的地址路径为空：照登录时的规则补成 /client 再连接（第 1 轮审查 D6）', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    const bare = tm.clientUrl.replace(/\/client$/, '');
    const { m, views } = manager(memoryStore({ url: bare, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' }));
    m.start();
    expect(views[0]).toMatchObject({ phase: 'main', url: tm.clientUrl });
    await until(() => views.at(-1)?.state === 'connected', 'connected');
  });

  test('保存了地址但没有凭据（加密存储不可用、退出过登录）：登录页预先填好地址和用户名，不连接', async () => {
    const { m, views } = manager(memoryStore({ url: 'wss://localhost:1/client', caPem: null, username: 'alice', refreshToken: null, expiresAt: null }));
    m.start();
    expect(views.at(-1)).toMatchObject({ phase: 'login', url: 'wss://localhost:1/client', username: 'alice', caLabel: null });
    expect(m.client).toBeNull();
  });

  test('退出登录：请管理端作废凭据，断开连接，删掉凭据，回登录页', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    const api = countingApi();
    const { m, views } = manager(store, { accountApi: api });
    m.start();
    m.setCa('ca.pem', tm.ca);
    await m.login(tm.clientUrl, 'alice', PASSWORD);
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    const refresh = store.saved[0]!.refreshToken;
    const client = m.client!;
    await m.logout();
    expect(api.calls.logout).toBe(1);
    await expect(tm.ticket(refresh)).rejects.toThrow();
    expect(store.cleared).toBe(1);
    expect(client.connected).toBe(false);
    expect(m.client).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: null, state: 'closed', url: tm.clientUrl, username: 'alice' });
  });

  test('退出登录时删不掉本地的凭据：照样断开、回登录页，提示"本地登录信息没能删掉"（第 1 轮审查 D9）', async () => {
    const { tm } = await setup();
    const store = memoryStore();
    store.clearToken = () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    };
    const { m, views } = manager(store);
    m.start();
    m.setCa('ca.pem', tm.ca);
    await m.login(tm.clientUrl, 'alice', PASSWORD);
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    const client = m.client!;
    await m.logout();
    expect(client.connected).toBe(false);
    expect(m.client).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login', state: 'closed', url: tm.clientUrl, username: 'alice' });
    expect(views.at(-1)?.error).toContain('本地登录信息没能删掉');
    expect(JSON.stringify(views)).not.toMatch(/deepsea_rt_/);
  });

  test('登录失效时删不掉本地的凭据：照样回登录页，提示里两件事都有（第 1 轮审查 D9）', async () => {
    const { tm } = await setup();
    const refreshToken = await tm.login('alice', PASSWORD);
    await accountApi.logout({ base: tm.clientApiBase, ca: tm.ca }, refreshToken);
    const store = memoryStore({ url: tm.clientUrl, caPem: tm.ca, username: 'alice', refreshToken, expiresAt: '2099-01-01T00:00:00.000Z' });
    store.clearToken = () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    };
    const { m, views } = manager(store);
    m.start();
    await until(() => views.at(-1)?.phase === 'login', 'back to login');
    expect(views.at(-1)?.error).toContain('登录已失效，请重新登录');
    expect(views.at(-1)?.error).toContain('本地登录信息没能删掉');
    expect(m.client).toBeNull();
  });

  test('退出登录时管理端不在：照样删掉本地的凭据，回登录页', async () => {
    const { tm: t } = await setup();
    const store = memoryStore();
    const { m, views } = manager(store);
    m.start();
    m.setCa('ca.pem', t.ca);
    await m.login(t.clientUrl, 'alice', PASSWORD);
    await t.stop();
    tm = undefined;
    await m.logout();
    expect(store.cleared).toBe(1);
    expect(views.at(-1)).toMatchObject({ phase: 'login' });
  });
});

describe('ConnectionManager / 没有分配 VM', () => {
  test('登录后换票据 vm 为 null：没有分配 VM 的页面，不连接；分配后点重试就连上', async () => {
    const { tm, subId } = await setup(false);
    const { m, views } = manager(memoryStore());
    m.start();
    m.setCa('ca.pem', tm.ca);
    expect(await m.login(tm.clientUrl, 'alice', PASSWORD)).toEqual({ ok: true });
    await until(() => views.at(-1)?.phase === 'no_vm', 'no_vm page');
    expect(views.at(-1)).toMatchObject({ phase: 'no_vm', reclaimed: false });
    const { vmId, agentToken } = await tm.createVm('vm-b');
    tm.markReady(vmId);
    await tm.assign(vmId, subId);
    await tm.connectAgent(agentToken);
    await m.retry();
    await until(() => views.at(-1)?.phase === 'main' && views.at(-1)?.state === 'connected', 'connected after retry');
    expect(views.at(-1)?.vmName).toBe('vm-b');
  });

  test('没有 VM 时按 noVmRetryMs 自动重试', async () => {
    const { tm, subId } = await setup(false);
    const api = countingApi();
    const { m, views } = manager(memoryStore(), { accountApi: api, noVmRetryMs: 200 });
    m.start();
    m.setCa('ca.pem', tm.ca);
    await m.login(tm.clientUrl, 'alice', PASSWORD);
    await until(() => views.at(-1)?.phase === 'no_vm', 'no_vm page');
    const before = api.calls.ticket!;
    await until(() => api.calls.ticket! >= before + 2, 'two automatic retries', 3000);
    const { vmId, agentToken } = await tm.createVm('vm-b');
    tm.markReady(vmId);
    await tm.assign(vmId, subId);
    await tm.connectAgent(agentToken);
    await until(() => views.at(-1)?.phase === 'main' && views.at(-1)?.state === 'connected', 'connected after auto retry', 5000);
  });
});

describe('ConnectionManager / 改密码', () => {
  async function loggedIn(api?: AccountApiLike) {
    const { tm } = await setup();
    const store = memoryStore();
    const r = manager(store, api === undefined ? {} : { accountApi: api });
    r.m.start();
    r.m.setCa('ca.pem', tm.ca);
    await r.m.login(tm.clientUrl, 'alice', PASSWORD);
    await until(() => r.views.at(-1)?.state === 'connected', 'connected');
    return { tm, store, ...r };
  }

  test('两次新密码不一致：只在本地提示，不发请求', async () => {
    const api = countingApi();
    const { m } = await loggedIn(api);
    expect(await m.changePassword(PASSWORD, NEW_PASSWORD, `${NEW_PASSWORD}x`)).toEqual({ ok: false, error: '两次输入的新密码不一样' });
    expect(api.calls.changePassword).toBe(0);
  });

  test('原密码不对：提示"原密码不对"，仍保持登录；新密码太短：提示"新密码至少 8 位"', async () => {
    const { m, views, store } = await loggedIn();
    expect(await m.changePassword('deepsea-test-wrong-old', NEW_PASSWORD, NEW_PASSWORD)).toEqual({ ok: false, error: '原密码不对' });
    expect(await m.changePassword(PASSWORD, 'short', 'short')).toEqual({ ok: false, error: '新密码至少 8 位' });
    expect(views.at(-1)?.phase).toBe('main');
    expect(store.saved).toHaveLength(1);
    expect(store.cleared).toBe(0);
  });

  test('改密码成功：保存管理端返回的新凭据，随后 4003 断开后用新凭据重新连上，不回登录页', async () => {
    const { m, views, store, secrets } = await loggedIn();
    const oldRefresh = store.saved[0]!.refreshToken;
    // 登录之前的登录页不算：只看改密码之后的变化
    const before = views.length;
    expect(await m.changePassword(PASSWORD, NEW_PASSWORD, NEW_PASSWORD)).toEqual({ ok: true });
    expect(store.saved).toHaveLength(2);
    const newRefresh = store.saved[1]!.refreshToken;
    expect(newRefresh).toMatch(/^deepsea_rt_/);
    expect(newRefresh).not.toBe(oldRefresh);
    expect(secrets).toContain(NEW_PASSWORD);
    expect(secrets).toContain(newRefresh);
    // 4003 之后重连成功：出现过"正在重连"之外的断开，最后回到已连接，一直没回登录页
    const after = (): ConnectionView[] => views.slice(before);
    await until(() => after().at(-1)?.state === 'connected' && after().some((v) => v.state !== 'connected'), 'reconnected after 4003', 5000);
    expect(after().some((v) => v.phase === 'login')).toBe(false);
    expect(store.cleared).toBe(0);
  });

  /**
   * 管理端先发 4003 再回改密码的 HTTP 响应（第 1 轮审查 D1）：改密码的响应压住，等使用端拿旧凭据换票据回了 401 之后才放行。
   * holdOldTicketUntilChanged 为 true 时，旧凭据换票据的 401 也压住，等改密码的响应交回去之后才放行（凭据在换票据期间换了）。
   */
  function racingApi(holdOldTicketUntilChanged: boolean) {
    const api = countingApi();
    let oldRefresh: string | null = null;
    let changeResolved = false;
    let oldTicket401 = 0;
    const newTickets: string[] = [];
    api.changePassword = async (ep, refresh, body) => {
      api.calls.changePassword!++;
      oldRefresh = refresh;
      const r = await accountApi.changePassword(ep, refresh, body);
      // 4003 已发出：等使用端用旧凭据换票据回了 401，再把响应交回去
      await until(() => oldTicket401 > 0, 'ticket with old refresh rejected');
      changeResolved = true;
      return r;
    };
    api.ticket = async (ep, refresh) => {
      api.calls.ticket!++;
      const r = await accountApi.ticket(ep, refresh);
      if (refresh === oldRefresh && !r.ok && r.status === 401) {
        oldTicket401++;
        if (holdOldTicketUntilChanged) await until(() => changeResolved, 'change password response delivered');
      } else if (oldRefresh !== null && refresh !== oldRefresh && r.ok) {
        newTickets.push(refresh);
      }
      return r;
    };
    return { api, newTickets, oldTicket401: () => oldTicket401 };
  }

  test.each([
    ['旧凭据换票据回 401 时改密码的响应还没到', false],
    ['旧凭据换票据期间改密码的响应到了（凭据在请求期间换了）', true],
  ])('4003 先到、改密码的响应后到（D1）：%s → 按网络错误重试，不回登录页，保存新凭据，用新凭据连上', async (_name, hold) => {
    const race = racingApi(hold);
    const { m, views, store } = await loggedIn(race.api);
    const before = views.length;
    expect(await m.changePassword(PASSWORD, NEW_PASSWORD, NEW_PASSWORD)).toEqual({ ok: true });
    expect(race.oldTicket401()).toBeGreaterThan(0);
    expect(store.saved).toHaveLength(2);
    const newRefresh = store.saved[1]!.refreshToken;
    expect(store.current?.refreshToken).toBe(newRefresh);
    const after = (): ConnectionView[] => views.slice(before);
    await until(() => after().at(-1)?.state === 'connected' && race.newTickets.length > 0, 'connected with new refresh', 3000);
    expect(race.newTickets).toContain(newRefresh);
    expect(after().some((v) => v.phase === 'login')).toBe(false);
    expect(store.cleared).toBe(0);
  });

  test.each([
    [{ ok: false, status: 423, error: 'locked', retryAfterSec: 600 }, '尝试次数过多，请 10 分钟后再试'],
    [{ ok: false, status: 423, error: 'locked' }, '尝试次数过多，请稍后再试'],
    [{ ok: false, status: 503, error: 'busy' }, '管理端忙，请稍后再试'],
    [{ ok: false, status: 429, error: 'too_many_attempts', retryAfterSec: 6 }, '尝试太频繁，请稍后再试'],
  ] as const)('改密码回 %j：提示"%s"，仍保持登录（D4）', async (reply, text) => {
    const api = countingApi();
    api.changePassword = async () => (api.calls.changePassword!++, { ...reply });
    const { m, views, store } = await loggedIn(api);
    expect(await m.changePassword(PASSWORD, NEW_PASSWORD, NEW_PASSWORD)).toEqual({ ok: false, error: text });
    expect(api.calls.changePassword).toBe(1);
    expect(views.at(-1)?.phase).toBe('main');
    expect(store.saved).toHaveLength(1);
  });

  test('新密码超过 128 位：直接拒绝，不发请求；正好 128 位照常发（D4）', async () => {
    const api = countingApi();
    const { m } = await loggedIn(api);
    const long = 'deepsea-test-'.padEnd(129, 'x');
    expect(await m.changePassword(PASSWORD, long, long)).toEqual({ ok: false, error: '新密码最多 128 位' });
    expect(api.calls.changePassword).toBe(0);
    // 超过上限的两次输入只差在末尾：先比较整串，提示不一致
    expect(await m.changePassword(PASSWORD, `${long}a`, `${long}b`)).toEqual({ ok: false, error: '两次输入的新密码不一样' });
    expect(api.calls.changePassword).toBe(0);
    const max = 'deepsea-test-'.padEnd(128, 'y');
    expect(await m.changePassword(PASSWORD, max, max)).toEqual({ ok: true });
    expect(api.calls.changePassword).toBe(1);
  });

  test('改密码的响应到达前已经退出登录（D1）：不保存新凭据，不重新连接', async () => {
    const api = countingApi();
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let responded = false;
    api.changePassword = async (ep, refresh, body) => {
      api.calls.changePassword!++;
      const r = await accountApi.changePassword(ep, refresh, body);
      responded = true;
      await released;
      return r;
    };
    const { m, views, store } = await loggedIn(api);
    const pending = m.changePassword(PASSWORD, NEW_PASSWORD, NEW_PASSWORD);
    await until(() => responded, 'manager responded');
    await m.logout();
    release();
    const r = await pending;
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/deepsea_rt_/);
    expect(store.saved).toHaveLength(1);
    expect(store.current?.refreshToken).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login' });
    expect(m.client).toBeNull();
  });
});
