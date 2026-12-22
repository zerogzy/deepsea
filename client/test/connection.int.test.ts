// 登录和连接管理（p1c design.md 决策 3）：openGateway、ConnectionManager，连 test-kit 网关。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../packages/test-kit/src/index.ts';
import type { TestGateway } from '../../packages/test-kit/src/index.ts';
import type { ClientStatus } from '../../packages/client-core/src/index.ts';
import { CONNECTION_STATE_TEXT, isGatewayUrl, LOGIN_FAILURE_TEXT, nextConnectionState, openGateway, trustedCa } from '../src/main/agent-remote.ts';
import type { ConnectionState } from '../src/main/agent-remote.ts';
import type { AuthStore, AuthToSave, SavedAuth } from '../src/main/auth-store.ts';
import { ConnectionManager, SAVED_CA_LABEL } from '../src/main/connection.ts';
import type { ConnectionView } from '../src/main/connection.ts';

let gw: TestGateway | undefined;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  await gw?.close();
  gw = undefined;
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
      s.current = { url: a.url, caPem: a.caPem, token: a.token };
      return { tokenSaved: true };
    },
    clearToken: () => {
      s.cleared++;
      if (s.current !== null) s.current = { ...s.current, token: null };
    },
  };
  return s;
}

function manager(store: AuthStore): { m: ConnectionManager; views: ConnectionView[] } {
  const m = new ConnectionManager({ store });
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  cleanups.push(() => m.close());
  return { m, views };
}

async function until(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('isGatewayUrl、trustedCa', () => {
  test('只接受 wss:// 开头、能解析、不带用户名密码的地址', () => {
    expect(isGatewayUrl('wss://localhost:443/client')).toBe(true);
    for (const u of ['ws://localhost/client', 'https://localhost/client', 'WSS://localhost/client', ' wss://x/', 'wss://', 'wss://user:pw@host/client', '']) {
      expect(isGatewayUrl(u)).toBe(false);
    }
  });

  test('没给 CA 时用 Node 自带的根证书，给了就用它', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMOOR\n-----END CERTIFICATE-----\n';
    expect(trustedCa(pem)).toBe(pem);
    const roots = trustedCa(null);
    expect(roots).toContain('-----BEGIN CERTIFICATE-----');
    expect(roots.split('-----BEGIN CERTIFICATE-----').length).toBeGreaterThan(10);
  });
});

describe('openGateway', () => {
  test('地址、token、CA 都对：返回已连上的客户端', async () => {
    gw = await startTestGateway();
    const r = await openGateway({ url: `${gw.url}/client`, token: gw.clientToken('client-agent-a'), caPem: gw.ca });
    expect(r.ok).toBe(true);
    if (r.ok) {
      cleanups.push(() => r.client.close());
      expect(r.client.connected).toBe(true);
    }
  });

  test('地址不是 wss://：不发起连接，返回 bad_url', async () => {
    gw = await startTestGateway();
    const r = await openGateway({ url: `${gw.url.replace('wss://', 'ws://')}/client`, token: gw.clientToken('client-agent-a'), caPem: gw.ca });
    expect(r).toEqual({ ok: false, failure: 'bad_url' });
    expect(gw.logs().filter((e) => e.event === 'client_connected' || e.event === 'auth_failed')).toEqual([]);
  });

  test('token 不对：auth_failed', async () => {
    gw = await startTestGateway();
    const r = await openGateway({ url: `${gw.url}/client`, token: 'moor-test-wrong-token', caPem: gw.ca });
    expect(r).toEqual({ ok: false, failure: 'auth_failed' });
  });

  test('没给 CA（用系统根证书）连测试 CA 签的网关：tls，不重试到超时', async () => {
    gw = await startTestGateway();
    const started = Date.now();
    const r = await openGateway({ url: `${gw.url}/client`, token: gw.clientToken('client-agent-a'), caPem: null }, { timeoutMs: 10_000 });
    expect(r).toEqual({ ok: false, failure: 'tls' });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(gw.logs().filter((e) => e.event === 'client_connected')).toEqual([]);
  });

  test('CA 不是 PEM 证书：tls', async () => {
    gw = await startTestGateway();
    expect(await openGateway({ url: `${gw.url}/client`, token: 'x', caPem: 'not a pem' })).toEqual({ ok: false, failure: 'tls' });
  });

  test('网关不在：到期限返回 unreachable', async () => {
    gw = await startTestGateway();
    const url = `${gw.url}/client`;
    const token = gw.clientToken('client-agent-a');
    const ca = gw.ca;
    await gw.close();
    gw = undefined;
    const r = await openGateway({ url, token, caPem: ca }, { timeoutMs: 500, client: { backoff: { initialMs: 20, maxMs: 50, jitter: 0 } } });
    expect(r).toEqual({ ok: false, failure: 'unreachable' });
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

describe('ConnectionManager', () => {
  test('没有保存的登录信息：显示登录页，不连接', async () => {
    gw = await startTestGateway();
    const { m, views } = manager(memoryStore());
    m.start();
    expect(views.at(-1)).toMatchObject({ phase: 'login', url: '', caLabel: null, error: null });
    expect(m.client).toBeNull();
  });

  test('登录失败什么也不保存，登录页带提示；成功后才保存并进主界面', async () => {
    gw = await startTestGateway();
    const store = memoryStore();
    const { m, views } = manager(store);
    m.start();
    m.setCa('C:\\moor-test\\ca.pem', gw.ca);
    expect(await m.login(`${gw.url}/client`, 'moor-test-wrong-token')).toEqual({ ok: false, error: LOGIN_FAILURE_TEXT.auth_failed });
    expect(store.saved).toEqual([]);
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: 'token 不对', caLabel: 'C:\\moor-test\\ca.pem' });
    const token = gw.clientToken('client-agent-a');
    expect(await m.login(`${gw.url}/client`, token)).toEqual({ ok: true });
    expect(store.saved).toEqual([{ url: `${gw.url}/client`, caPem: gw.ca, token }]);
    expect(views.at(-1)).toMatchObject({ phase: 'main', error: null, state: 'connected', stateText: '已连接' });
    expect(m.client?.connected).toBe(true);
    // 界面数据里没有 token
    expect(JSON.stringify(views)).not.toContain(token);
  });

  test('登录信息存不下：关掉已经连上的客户端，留在登录页并提示，提示里没有 token', async () => {
    gw = await startTestGateway();
    const store = memoryStore();
    store.save = () => {
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    };
    const { m, views } = manager(store);
    m.start();
    m.setCa('ca.pem', gw.ca);
    const token = gw.clientToken('client-agent-a');
    const r = await m.login(`${gw.url}/client`, token);
    expect(r).toEqual({ ok: false, error: '登录信息保存失败（ENOSPC），请检查数据目录' });
    // 前提：确实连上过网关
    expect(gw.logs().some((e) => e.event === 'client_connected')).toBe(true);
    await gw.waitForLog('client_disconnected');
    expect(m.client).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: r.ok ? null : r.error });
    expect(JSON.stringify(views)).not.toContain(token);
  });

  test('有保存的 token：自动连接，先进主界面再变成已连接', async () => {
    gw = await startTestGateway();
    const { m, views } = manager(memoryStore({ url: `${gw.url}/client`, caPem: gw.ca, token: gw.clientToken('client-agent-a') }));
    m.start();
    expect(views[0]).toMatchObject({ phase: 'main', state: 'connecting', caLabel: SAVED_CA_LABEL });
    await until(() => views.at(-1)?.state === 'connected', 'connected');
  });

  test('保存的 token 被拒绝：删掉 token，回登录页并提示 token 不对', async () => {
    gw = await startTestGateway();
    const store = memoryStore({ url: `${gw.url}/client`, caPem: gw.ca, token: 'moor-test-revoked-token' });
    const { m, views } = manager(store);
    m.start();
    await until(() => views.at(-1)?.phase === 'login', 'back to login');
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: 'token 不对', url: `${gw.url}/client` });
    expect(store.cleared).toBe(1);
    expect(store.current?.token).toBeNull();
    expect(m.client).toBeNull();
  });

  test('保存了地址但没有 token（加密存储不可用、退出过登录）：登录页预先填好地址，不连接', async () => {
    gw = await startTestGateway();
    const { m, views } = manager(memoryStore({ url: `${gw.url}/client`, caPem: null, token: null }));
    m.start();
    expect(views.at(-1)).toMatchObject({ phase: 'login', url: `${gw.url}/client`, caLabel: null });
    expect(m.client).toBeNull();
  });

  test('退出登录：断开连接，删掉 token，回登录页', async () => {
    gw = await startTestGateway();
    const store = memoryStore();
    const { m, views } = manager(store);
    m.start();
    m.setCa('ca.pem', gw.ca);
    await m.login(`${gw.url}/client`, gw.clientToken('client-agent-a'));
    const client = m.client!;
    await m.logout();
    expect(store.cleared).toBe(1);
    expect(client.connected).toBe(false);
    expect(m.client).toBeNull();
    expect(views.at(-1)).toMatchObject({ phase: 'login', error: null, state: 'closed' });
  });

  test('断线时状态变成"连接断开，正在重连"，恢复后回到已连接', async () => {
    gw = await startTestGateway();
    const { m, views } = manager(memoryStore({ url: `${gw.url}/client`, caPem: gw.ca, token: gw.clientToken('client-agent-a') }));
    m.start();
    await until(() => views.at(-1)?.state === 'connected', 'connected');
    await gw.restart(200);
    await until(() => views.some((v) => v.stateText === '连接断开，正在重连'), 'reconnecting');
    await until(() => views.at(-1)?.state === 'connected', 'connected again', 10_000);
  });
});
