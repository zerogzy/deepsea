// 单元测试：后台会话、管理员和设置 API 的处理函数（p2-manager 任务 5.5，design.md 决策 4、7）。
// 直接调处理函数，不起 HTTP 服务器；不走 scrypt 的路径（删除管理员、设置）。
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { LoginThrottle, ScryptGate } from '../src/accounts/throttle.ts';
import { adminAccountRoutes } from '../src/admin/api-admins.ts';
import { settingsRoutes } from '../src/admin/api-settings.ts';
import type { AdminPrincipal, ApiRequest, ApiResponse, Route } from '../src/admin/http.ts';
import { AdminSessions, IDLE_MS, MAX_AGE_MS, sessionTokenFromCookie } from '../src/admin/session.ts';
import { createLogger } from '../src/log.ts';
import { DEFAULT_SETTINGS, resolveSettings, SETTING_KEYS } from '../src/settings.ts';
import type { SettingKey } from '../src/settings.ts';
import { openStore } from '../src/store/index.ts';
import type { Store } from '../src/store/index.ts';
import { hashToken } from '../src/tokens.ts';

const opened: Store[] = [];
afterEach(() => {
  for (const s of opened.splice(0)) s.close();
});

function open(): Store {
  const s = openStore(path.join(makeTempDir('admin-unit'), 'deepsea.db'));
  opened.push(s);
  return s;
}

function call(routes: Route[], method: string, pattern: string, req: Partial<ApiRequest>): Promise<ApiResponse> {
  const r = routes.find((x) => x.method === method && x.pattern === pattern);
  if (r === undefined) throw new Error(`no route ${method} ${pattern}`);
  return Promise.resolve(r.handler({ method, path: pattern, params: {}, query: new URLSearchParams(), body: undefined, ...req }));
}

describe('sessionTokenFromCookie', () => {
  test('从多个 cookie 里取出 deepsea_admin，同名取第一个；没有时 undefined', () => {
    expect(sessionTokenFromCookie('a=1; deepsea_admin=x; b=2')).toBe('x');
    expect(sessionTokenFromCookie('deepsea_admin=x;deepsea_admin=y')).toBe('x');
    expect(sessionTokenFromCookie('xdeepsea_admin=x; deepsea_adminx=y')).toBeUndefined();
    expect(sessionTokenFromCookie('deepsea_admin')).toBeUndefined();
    expect(sessionTokenFromCookie(undefined)).toBeUndefined();
  });
});

describe('AdminSessions', () => {
  const setup = (): { store: Store; clock: ReturnType<typeof createFakeClock>; sessions: AdminSessions; adminId: number } => {
    const store = open();
    const clock = createFakeClock();
    const adminId = store.admins.insert({ username: 'admin', passwordHash: 'x', createdAt: clock.now() }).id;
    return { store, clock, sessions: new AdminSessions(store, clock), adminId };
  };

  test('库里只存 SHA-256；凭据前缀和长度不对的不查库', () => {
    const { store, sessions, adminId } = setup();
    const token = sessions.create(adminId);
    expect(token).toMatch(/^deepsea_as_[A-Za-z0-9_-]{43}$/);
    expect(store.adminSessions.get(hashToken(token))?.adminId).toBe(adminId);
    expect(sessions.authenticate(`deepsea_admin=${token}`)).toEqual({ adminId, username: 'admin', sessionHash: hashToken(token) });
    expect(sessions.authenticate(`deepsea_admin=${token.slice('deepsea_as_'.length)}`)).toBeUndefined();
    expect(sessions.authenticate(`deepsea_admin=${token}x`)).toBeUndefined();
  });

  test('空闲正好 30 分钟还能用，超过就作废并删掉', () => {
    const { store, clock, sessions, adminId } = setup();
    const token = sessions.create(adminId);
    clock.advance(IDLE_MS);
    expect(sessions.authenticate(`deepsea_admin=${token}`)).toBeDefined();
    clock.advance(IDLE_MS + 1);
    expect(sessions.authenticate(`deepsea_admin=${token}`)).toBeUndefined();
    expect(store.adminSessions.get(hashToken(token))).toBeUndefined();
  });

  test('一直在用，签发满 12 小时作废', () => {
    const { clock, sessions, adminId } = setup();
    const token = sessions.create(adminId);
    const step = IDLE_MS - 1;
    let t = 0;
    while (t + step < MAX_AGE_MS) {
      clock.advance(step);
      t += step;
      expect(sessions.authenticate(`deepsea_admin=${token}`), `${t}`).toBeDefined();
    }
    clock.advance(MAX_AGE_MS - t - 1);
    expect(sessions.authenticate(`deepsea_admin=${token}`)).toBeDefined();
    clock.advance(1);
    expect(sessions.authenticate(`deepsea_admin=${token}`)).toBeUndefined();
  });

  test('destroyOthers 保留当前会话；删管理员后会话失效', () => {
    const { store, sessions, adminId } = setup();
    const a = sessions.create(adminId);
    const b = sessions.create(adminId);
    sessions.destroyOthers(adminId, hashToken(a));
    expect(sessions.authenticate(`deepsea_admin=${a}`)).toBeDefined();
    expect(sessions.authenticate(`deepsea_admin=${b}`)).toBeUndefined();
    store.admins.delete(adminId);
    expect(sessions.authenticate(`deepsea_admin=${a}`)).toBeUndefined();
  });
});

describe('管理员 API', () => {
  const routesFor = (store: Store): Route[] => {
    const clock = createFakeClock();
    return adminAccountRoutes({
      store,
      clock,
      logger: createLogger(() => {}),
      sessions: new AdminSessions(store, clock),
      throttle: new LoginThrottle(clock),
      gate: new ScryptGate(),
    });
  };
  const principal = (store: Store, username: string): AdminPrincipal => ({
    adminId: store.admins.byUsername(username)!.id,
    username,
    sessionHash: 'h',
  });

  test('删除最后一个管理员回 409 last_admin', async () => {
    const store = open();
    store.admins.insert({ username: 'only', passwordHash: 'x', createdAt: 0 });
    // 当前会话的管理员已经不在库里（另一个会话删的），他再删剩下的那个
    const ghost: AdminPrincipal = { adminId: 999, username: 'ghost', sessionHash: 'h' };
    const id = store.admins.byUsername('only')!.id;
    const res = await call(routesFor(store), 'DELETE', '/admin/api/admins/:id', { params: { id: String(id) }, admin: ghost });
    expect(res.status).toBe(409);
    expect((res.body as { error: string }).error).toBe('last_admin');
    expect(store.admins.count()).toBe(1);
  });

  test('删除：自己 409，没有的 ID 和不是数字的 ID 404，别人 204', async () => {
    const store = open();
    store.admins.insert({ username: 'a', passwordHash: 'x', createdAt: 0 });
    store.admins.insert({ username: 'b', passwordHash: 'x', createdAt: 0 });
    const routes = routesFor(store);
    const me = principal(store, 'a');
    const del = (id: string): Promise<ApiResponse> => call(routes, 'DELETE', '/admin/api/admins/:id', { params: { id }, admin: me });
    expect((await del(String(me.adminId))).status).toBe(409);
    for (const id of ['999', '0', '-1', '1.5', 'abc', '01', '99999999999999999999']) expect((await del(id)).status, id).toBe(404);
    expect((await del(String(principal(store, 'b').adminId))).status).toBe(204);
    expect(store.admins.list().map((x) => x.username)).toEqual(['a']);
  });

  test('请求体不是对象或字段类型不对回 400 bad_request', async () => {
    const store = open();
    store.admins.insert({ username: 'a', passwordHash: 'x', createdAt: 0 });
    const routes = routesFor(store);
    const me = principal(store, 'a');
    for (const body of [undefined, null, [], 'x', { username: 'a' }, { username: 1, password: 'deepsea-test-pass' }]) {
      expect((await call(routes, 'POST', '/admin/api/login', { body })).status).toBe(400);
      expect((await call(routes, 'POST', '/admin/api/admins', { body, admin: me })).status).toBe(400);
    }
    for (const body of [undefined, { oldPassword: 'x' }, { oldPassword: 1, newPassword: 'deepsea-test-pass' }]) {
      expect((await call(routes, 'POST', '/admin/api/password', { body, admin: me })).status).toBe(400);
    }
  });
});

// 第 1 轮审查 A2：管理员登录、改密码在 scrypt 之后同步地重新查锁定、账号行和会话
describe('scrypt 期间管理员账号变了（第 1 轮审查 A2）', () => {
  interface H {
    store: Store;
    routes: Route[];
    sessions: AdminSessions;
    adminId: number;
    /** 打开后 verify、hash 停在 scrypt 中，按调用先后排进 held。 */
    hold: { verify: boolean; hash: boolean; held: Array<() => void> };
  }
  const setup = (): H => {
    const store = open();
    const clock = createFakeClock();
    const sessions = new AdminSessions(store, clock);
    const hold: H['hold'] = { verify: false, hash: false, held: [] };
    const wait = (on: boolean): Promise<void> | undefined => (on ? new Promise<void>((r) => hold.held.push(r)) : undefined);
    const routes = adminAccountRoutes({
      store,
      clock,
      logger: createLogger(() => {}),
      sessions,
      throttle: new LoginThrottle(clock),
      gate: new ScryptGate({ maxConcurrent: 8 }),
      passwords: {
        hash: async (p) => {
          await wait(hold.hash);
          return `fake:${p}`;
        },
        verify: async (stored, p) => {
          await wait(hold.verify);
          return stored === `fake:${p}`;
        },
      },
    });
    const adminId = store.admins.insert({ username: 'admin', passwordHash: 'fake:deepsea-test-pass-1', createdAt: 0 }).id;
    return { store, routes, sessions, adminId, hold };
  };
  const login = (h: H, password: string): Promise<ApiResponse> =>
    call(h.routes, 'POST', '/admin/api/login', { body: { username: 'admin', password } });
  const signedIn = (h: H): AdminPrincipal => ({ adminId: h.adminId, username: 'admin', sessionHash: hashToken(h.sessions.create(h.adminId)) });
  const change = (h: H, me: AdminPrincipal, oldPassword: string, newPassword = 'deepsea-test-pass-9'): Promise<ApiResponse> =>
    call(h.routes, 'POST', '/admin/api/password', { body: { oldPassword, newPassword }, admin: me });
  const sessionRows = (h: H): unknown => h.store.db.prepare('SELECT COUNT(*) AS n FROM admin_sessions').get();
  /** 再错 n 次登录，返回最后一次的状态码。 */
  const failTimes = async (h: H, n: number): Promise<number> => {
    let s = 0;
    for (let i = 0; i < n; i++) s = (await login(h, `deepsea-test-wrong-${i}`)).status;
    return s;
  };

  test('登录在 scrypt 中时密码被改了：401 并计数，不签发会话', async () => {
    const h = setup();
    h.hold.verify = true;
    const p = login(h, 'deepsea-test-pass-1');
    expect(h.hold.held).toHaveLength(1);
    h.store.admins.setPassword(h.adminId, 'fake:deepsea-test-pass-2');
    h.hold.verify = false;
    h.hold.held.shift()!();
    expect((await p).status).toBe(401);
    expect(sessionRows(h)).toEqual({ n: 0 });
    expect(await failTimes(h, 4)).toBe(423);
  });

  test('登录在 scrypt 中时管理员被删除：401，不签发会话', async () => {
    const h = setup();
    h.store.admins.insert({ username: 'other', passwordHash: 'x', createdAt: 0 });
    h.hold.verify = true;
    const p = login(h, 'deepsea-test-pass-1');
    h.store.admins.delete(h.adminId);
    h.hold.held.shift()!();
    expect((await p).status).toBe(401);
    expect(sessionRows(h)).toEqual({ n: 0 });
  });

  test('同一用户名并发 5 次错误密码加 1 次正确密码：锁定后正确密码也回 423', async () => {
    const h = setup();
    h.hold.verify = true;
    const wrong = [0, 1, 2, 3, 4].map((i) => login(h, `deepsea-test-wrong-${i}`));
    const right = login(h, 'deepsea-test-pass-1');
    expect(h.hold.held).toHaveLength(6);
    for (let i = 0; i < 5; i++) h.hold.held.shift()!();
    expect((await Promise.all(wrong))[4]!.status).toBe(423);
    h.hold.held.shift()!();
    expect((await right).status).toBe(423);
    expect(sessionRows(h)).toEqual({ n: 0 });
  });

  test('改密码在验旧密码时密码被改了：按旧密码不对 401 并计数，哈希留着别人改的', async () => {
    const h = setup();
    const me = signedIn(h);
    h.hold.verify = true;
    const p = change(h, me, 'deepsea-test-pass-1');
    h.store.admins.setPassword(h.adminId, 'fake:deepsea-test-pass-2');
    h.hold.verify = false;
    h.hold.held.shift()!();
    const r = await p;
    expect(r.status).toBe(401);
    expect((r.body as { error: string }).error).toBe('bad_credentials');
    expect(h.store.admins.get(h.adminId)?.passwordHash).toBe('fake:deepsea-test-pass-2');
    expect(await failTimes(h, 4)).toBe(423);
  });

  test('改密码在算新哈希时会话被退出：401，不换哈希', async () => {
    const h = setup();
    const me = signedIn(h);
    h.hold.hash = true;
    const p = change(h, me, 'deepsea-test-pass-1');
    await new Promise((r) => setImmediate(r));
    expect(h.hold.held).toHaveLength(1);
    h.sessions.destroy(me.sessionHash);
    h.hold.held.shift()!();
    expect((await p).status).toBe(401);
    expect(h.store.admins.get(h.adminId)?.passwordHash).toBe('fake:deepsea-test-pass-1');
  });

  test('改密码在算新哈希时哈希被换了：401，不覆盖', async () => {
    const h = setup();
    const me = signedIn(h);
    h.hold.hash = true;
    const p = change(h, me, 'deepsea-test-pass-1');
    await new Promise((r) => setImmediate(r));
    expect(h.hold.held).toHaveLength(1);
    h.store.admins.setPassword(h.adminId, 'fake:deepsea-test-pass-2');
    h.hold.held.shift()!();
    expect((await p).status).toBe(401);
    expect(h.store.admins.get(h.adminId)?.passwordHash).toBe('fake:deepsea-test-pass-2');
  });

  test('并发 5 次旧密码不对加 1 次对的改密码：锁定后对的也回 423', async () => {
    const h = setup();
    const me = signedIn(h);
    h.hold.verify = true;
    const wrong = [0, 1, 2, 3, 4].map((i) => change(h, me, `deepsea-test-wrong-${i}`));
    const right = change(h, me, 'deepsea-test-pass-1');
    expect(h.hold.held).toHaveLength(6);
    for (let i = 0; i < 5; i++) h.hold.held.shift()!();
    expect((await Promise.all(wrong))[4]!.status).toBe(423);
    h.hold.held.shift()!();
    expect((await right).status).toBe(423);
    expect(h.store.admins.get(h.adminId)?.passwordHash).toBe('fake:deepsea-test-pass-1');
  });

  test('没有并发时登录、改密码照常成功', async () => {
    const h = setup();
    expect((await login(h, 'deepsea-test-pass-1')).status).toBe(200);
    expect((await change(h, signedIn(h), 'deepsea-test-pass-1')).status).toBe(204);
    expect(h.store.admins.get(h.adminId)?.passwordHash).toBe('fake:deepsea-test-pass-9');
  });
});

describe('设置 API', () => {
  /** 每个键一个不合规的值。 */
  const BAD: Record<SettingKey, unknown> = {
    'agentEntry.host': 'deepsea-manager',
    'agentEntry.port': 65536,
    'agentEntry.extraHostnames': ['bad host'],
    'agentEntry.allowFrom': 'lan',
    'login.ipAttemptsPerMinute': 0,
    'clientEntry.host': '',
    'clientEntry.port': -1,
    'clientEntry.hostnames': 'localhost',
    'admin.host': '0.0.0.0',
    'admin.port': 1.5,
    'audit.retentionDays': 0,
    'reclaim.idleMs': -1,
    'reclaim.unattendedMs': 2 ** 31,
    'limits.client.bytesPerSec': 0,
    'limits.client.bytesBurst': 1,
    'limits.client.framesPerSec': Number.NaN,
    'limits.client.framesBurst': 0.5,
    'limits.client.maxConnections': 0,
    'hyperv.enabled': 'yes',
    'upgrade.auto': 'yes',
    'hyperv.vmRoot': 'vms',
    'hyperv.imageCache': 'images',
    'hyperv.uplinkSwitch': '',
    'backup.hour': 24,
    'backup.keepDays': 0,
    'backup.dir': 'backups',
  };

  test('每个键的不合规值都回 400 bad_setting，field 是这个键，什么都不改', async () => {
    expect(Object.keys(BAD).sort()).toEqual([...SETTING_KEYS].sort());
    const store = open();
    const routes = settingsRoutes({ store, running: { ...DEFAULT_SETTINGS }, caPem: 'pem' });
    for (const key of SETTING_KEYS) {
      // 前面放一个合规的项，确认它也没写进去
      const res = await call(routes, 'PUT', '/admin/api/settings', { body: { 'audit.retentionDays': 7, [key]: BAD[key] } });
      expect(res.status, key).toBe(400);
      expect(res.body, key).toMatchObject({ error: 'bad_setting', field: key });
      expect(store.settings.all(), key).toEqual({});
    }
  });

  test('不认识的键、__proto__ 回 400；请求体不是对象回 400 bad_request', async () => {
    const store = open();
    const routes = settingsRoutes({ store, running: { ...DEFAULT_SETTINGS }, caPem: 'pem' });
    for (const k of ['deepsea.nothing', '__proto__', 'constructor', 'toString']) {
      const body = JSON.parse(`{${JSON.stringify(k)}: 1}`) as unknown;
      const res = await call(routes, 'PUT', '/admin/api/settings', { body });
      expect(res.body, k).toMatchObject({ error: 'bad_setting', field: k });
    }
    for (const body of [undefined, null, [], 3]) {
      expect((await call(routes, 'PUT', '/admin/api/settings', { body })).body).toMatchObject({ error: 'bad_request' });
    }
  });

  test('立即生效的项改了才调 onChange；监听相关的项改了 restartRequired', async () => {
    const store = open();
    const calls: SettingKey[][] = [];
    const running = { ...DEFAULT_SETTINGS };
    const routes = settingsRoutes({ store, running, caPem: 'pem', onChange: (keys) => calls.push(keys) });
    const put = (body: unknown): Promise<ApiResponse> => call(routes, 'PUT', '/admin/api/settings', { body });

    let res = await put({ 'audit.retentionDays': DEFAULT_SETTINGS['audit.retentionDays'] });
    expect(calls).toEqual([]);
    res = await put({ 'audit.retentionDays': 7, 'clientEntry.port': 9000 });
    expect(calls).toEqual([['audit.retentionDays']]);
    expect(res.body).toMatchObject({ restartRequired: true });
    expect(resolveSettings(store.settings.all())['audit.retentionDays']).toBe(7);
    // 改回启动时的值，就不用重启了
    res = await put({ 'clientEntry.port': running['clientEntry.port'] });
    expect(res.body).toMatchObject({ restartRequired: false });
  });

  test('ca.crt 原样回 PEM', async () => {
    const routes = settingsRoutes({ store: open(), running: { ...DEFAULT_SETTINGS }, caPem: 'deepsea-test-pem' });
    expect(await call(routes, 'GET', '/admin/api/ca.crt', {})).toEqual({
      status: 200,
      text: { contentType: 'application/x-pem-file', content: 'deepsea-test-pem' },
    });
  });
});
