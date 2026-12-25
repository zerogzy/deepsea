// 场景测试（集成层）：desktop-client「安装包自带连接信息」（p3b-vm-access design.md 决策 11，tasks.md 18.2）的登录状态机部分。
// 界面上的两项（「只填用户名和密码」、「连接文件损坏」的页面）在 bundled-connection.ui.test.ts；这里不起 Electron，直接
// new ConnectionManager，传 bundled（loadBundledConnection 读临时目录里的连接文件得到），断言 view()、保存的登录信息、
// 子账号 API 和 createClient 的调用（地址、CA）。
//
// 组装：startUiBackend（测试管理端 + 分到 vm-a 的子账号 + 进程内中转端），应用经 be.appLink 连 be.url；
// ConnectionManager 用 connection-helpers.ts 的 memoryStore、bundle-helpers.ts 的 switchableApi（照常转给真的 account-api，
// 记下每次调用的 endpoint）和 countingCreateClient（记下 url、ca 再交给真的 createClient），重连退避用 FAST。
//
// 造数据：
// - 合规的连接文件：{v:1, url: be.url, caPem: be.ca}；
// - 「换了新的安装包」：数据目录（memoryStore）里保存着"用旧地址登录"的信息：旧地址是 countingListener（只数连接的 TCP 监听）
//   的 wss://127.0.0.1:<端口>/client，旧 CA 是测试里生成的另一张 CA（testPems().caB），用户名和记住登录的凭据是测试直接对
//   管理端（be.manager.clientApiBase，不经 appLink）用 be 的子账号登录拿到的真凭据（同一个管理端，凭据有效）；
// - 「连接文件损坏」三种：不是 JSON、url 以 ws:// 开头、缺 caPem；存着有效凭据的登录信息（不然"没有连接"不说明问题），
//   保存的地址也指向 countingListener；
// - "不显示登录页"：start 之后发出的每个 view 的 phase 都不是 'login'；
// - 带连接文件时 setCa / setCaFile / clearCa：选的是 testPems().caB（不是 be 的 CA），之后登录成功，并且登录、换票据、
//   createClient 用的都是 be.ca。
//
// 规格里的"登录页上没有网关地址和 CA 证书的输入项"在界面层断言；这一层断言 view().bundled 为 true（登录页按它决定显示哪些项）。
// 带连接文件时登录页没有地址输入框，这里调 login 时地址传空串（界面传什么不在本层的规格里，见报告）。
import { afterEach, beforeAll, expect, test } from 'vitest';
import { accountApi, accountApiBase } from '../../../../packages/client-core/src/index.ts';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { loadBundledConnection } from '../../../src/main/bundled-connection.ts';
import type { BundledState } from '../../../src/main/bundled-connection.ts';
import type { SavedAuth } from '../../../src/main/auth-store.ts';
import { ConnectionManager } from '../../../src/main/connection.ts';
import type { ConnectionView } from '../../../src/main/connection.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';
import { countingCreateClient, countingListener, switchableApi, testPems, writeConnectionFile } from './bundle-helpers.ts';
import type { CountingCreateClient, CountingListener, SwitchApi, TestPems } from './bundle-helpers.ts';
import { recording } from './chat-recording.ts';
import { FAST, logCount, memoryStore, until } from './connection-helpers.ts';
import type { MemoryStore } from './connection-helpers.ts';
import { SETTLE_MS, sleep } from './login-helpers.ts';

/** 每个用例的期限：起后端（约 1 秒）、登录或自动连接、等状态变化，再加 SETTLE_MS。 */
const TEST_TIMEOUT_MS = 15_000;

let pems: TestPems;
beforeAll(async () => {
  pems = await testPems();
});

let be: UiBackend | undefined;
let listener: CountingListener | undefined;
let managers: ConnectionManager[] = [];
afterEach(async () => {
  for (const m of managers) await m.close().catch(() => {});
  managers = [];
  await listener?.close();
  listener = undefined;
  await be?.close();
  be = undefined;
});

interface Harness {
  m: ConnectionManager;
  store: MemoryStore;
  api: SwitchApi;
  clients: CountingCreateClient;
  views: ConnectionView[];
  last(): ConnectionView;
}

function harness(bundled: BundledState | undefined, initial: SavedAuth | null = null): Harness {
  const store = memoryStore(initial);
  const api = switchableApi();
  const clients = countingCreateClient();
  const m = new ConnectionManager({ store, accountApi: api, createClient: clients.create, clientOptions: FAST, ...(bundled !== undefined ? { bundled } : {}) });
  managers.push(m);
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  return { m, store, api, clients, views, last: () => m.view() };
}

/** 合规的连接文件（be 的地址和 CA）经 loadBundledConnection 读出来。 */
function bundledFor(b: UiBackend): BundledState {
  const dir = makeTempDir('bundle-int');
  const state = loadBundledConnection(writeConnectionFile(dir, { v: 1, url: b.url, caPem: b.ca }));
  // 前提：合规的文件读出来是 ok
  expect(state).toEqual({ kind: 'ok', connection: { url: b.url, caPem: b.ca } });
  return state;
}

/** 测试直接对管理端（不经 appLink）用 be 的子账号登录，拿到真的记住登录的凭据。 */
async function realRefresh(b: UiBackend): Promise<{ refreshToken: string; expiresAt: string }> {
  const r = await accountApi.login({ base: b.manager.clientApiBase, ca: b.ca }, { username: b.username, password: b.password });
  if (!r.ok) throw new Error(`deepsea-test: 准备凭据时登录失败（${r.status} ${r.error}）`);
  return { refreshToken: r.refreshToken, expiresAt: r.expiresAt };
}

/** 登录、换票据、createClient 用的都是 be 的地址和 CA。 */
function expectUsedBackend(h: Harness, b: UiBackend): void {
  const base = accountApiBase(b.url);
  for (const l of h.api.logins) expect(l).toEqual({ base, ca: b.ca });
  expect(h.api.tickets.length).toBeGreaterThanOrEqual(1);
  for (const t of h.api.tickets) expect({ base: t.base, ca: t.ca }).toEqual({ base, ca: b.ca });
  expect(h.clients.calls.length).toBeGreaterThanOrEqual(1);
  for (const c of h.clients.calls) expect(c).toEqual({ url: b.url, ca: b.ca });
}

async function bundledLogin(h: Harness, b: UiBackend): Promise<void> {
  expect(await h.m.login('', b.username, b.password)).toEqual({ ok: true });
  await until(() => h.last().phase === 'main' && h.last().state === 'connected', '登录后进入主界面、已连接');
}

test('安装包自带连接信息 / 退出登录之后：回到登录页，用户名预先填好，仍然是带连接文件的登录页（bundled 为 true）', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const h = harness(bundledFor(be));
  h.m.start();
  expect(h.last()).toMatchObject({ phase: 'login', bundled: true });
  await bundledLogin(h, be);
  expect(h.last().bundled).toBe(true);
  expectUsedBackend(h, be);
  // 保存的登录信息用的是连接文件里的地址和 CA
  expect(h.store.saved.at(-1)).toMatchObject({ url: be.url, caPem: be.ca, username: be.username });

  await h.m.logout();
  await until(() => h.last().phase === 'login', '退出登录后回到登录页');
  expect(h.last()).toMatchObject({ phase: 'login', username: be.username, bundled: true });
  expect(h.store.current?.refreshToken ?? null).toBeNull();
});

test('安装包自带连接信息 / 换了新的安装包：数据目录里存着旧地址的登录信息，启动后连的是连接文件里的新地址，自动连上，不显示登录页', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  listener = await countingListener();
  const oldUrl = `wss://127.0.0.1:${listener.port}/client`;
  const { refreshToken, expiresAt } = await realRefresh(be);
  const h = harness(bundledFor(be), { url: oldUrl, caPem: pems.caB.certPem, username: be.username, refreshToken, expiresAt });
  const connectedBefore = logCount(be, 'client_connected');

  h.m.start();
  await until(() => h.last().phase === 'main' && h.last().state === 'connected', '自动连上');
  expect(h.views.filter((v) => v.phase === 'login'), '不应显示登录页').toEqual([]);
  expect(h.last().phase).not.toBe('login');
  expect(h.api.calls.login).toBe(0);
  // 连的是新地址：换票据、createClient 用的都是连接文件里的地址和 CA，管理端多了一条 client_connected
  expectUsedBackend(h, be);
  expect(h.api.tickets[0]!.outcome).toEqual({ ok: true });
  expect(logCount(be, 'client_connected')).toBe(connectedBefore + 1);
  // 旧地址一个连接也没收到
  await sleep(SETTLE_MS);
  expect(listener.connections(), '不应连旧地址').toBe(0);
  expect(h.store.cleared).toBe(0);
});

test('安装包自带连接信息 / 没有连接文件：view().bundled 为 false，照旧显示带地址和 CA 的登录页', () => {
  const omitted = harness(undefined);
  omitted.m.start();
  expect(omitted.last()).toMatchObject({ phase: 'login', bundled: false });
  const none = harness({ kind: 'none' });
  none.m.start();
  expect(none.last()).toMatchObject({ phase: 'login', bundled: false });
  // 没有连接文件的文件位置读出来是 none
  expect(loadBundledConnection(null)).toEqual({ kind: 'none' });
});

test('安装包自带连接信息 / 连接文件损坏：不是 JSON、url 以 ws:// 开头、缺 caPem 都是 broken；phase 为 broken，start、login 都不发起任何连接', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  listener = await countingListener();
  const dir = makeTempDir('bundle-broken');
  const files = {
    notJson: writeConnectionFile(dir, '{"v":1,"url":"wss://127.0.0.1/client", deepsea-test', 'not-json.json'),
    ws: writeConnectionFile(dir, { v: 1, url: `ws://127.0.0.1:${listener.port}/client`, caPem: be.ca }, 'ws.json'),
    noCa: writeConnectionFile(dir, { v: 1, url: be.url }, 'no-ca.json'),
  };
  const { refreshToken, expiresAt } = await realRefresh(be);
  const connectedBefore = logCount(be, 'client_connected');
  const hs: Harness[] = [];
  for (const [name, file] of Object.entries(files)) {
    const state = loadBundledConnection(file);
    expect(state, name).toEqual({ kind: 'broken' });
    // 保存着有效的登录信息：要不是连接文件损坏，start 会自动连接
    const h = harness(state, { url: be.url, caPem: be.ca, username: be.username, refreshToken, expiresAt });
    hs.push(h);
    h.m.start();
    expect(h.last().phase, name).toBe('broken');
    const r = await h.m.login(be.url, be.username, be.password);
    expect(r.ok, name).toBe(false);
    expect(h.last().phase, name).toBe('broken');
  }
  await sleep(SETTLE_MS);
  for (const h of hs) {
    expect(h.last().phase).toBe('broken');
    expect(h.views.filter((v) => v.phase !== 'broken'), '不应显示登录页或主界面').toEqual([]);
    expect(h.api.calls).toEqual({ login: 0, ticket: 0, logout: 0, changePassword: 0 });
    expect(h.clients.calls).toEqual([]);
    expect(h.m.client ?? null).toBeNull();
    expect(h.store.saved).toEqual([]);
  }
  expect(listener.connections(), '不应向连接文件里的 ws:// 地址发起连接').toBe(0);
  expect(logCount(be, 'client_connected')).toBe(connectedBefore);
});

test('安装包自带连接信息：带连接文件时 setCa 选别的 CA 不起作用，登录、换票据、连接仍用连接文件里的 CA', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const h = harness(bundledFor(be));
  h.m.start();
  const labelBefore = h.last().caLabel;
  h.m.setCa('C:\\deepsea-test\\other-ca.pem', pems.caB.certPem);
  expect(h.last().caLabel).toBe(labelBefore);
  await bundledLogin(h, be);
  expectUsedBackend(h, be);
  expect(h.store.saved.at(-1)?.caPem).toBe(be.ca);
});

test('安装包自带连接信息：带连接文件时 setCaFile 返回失败、不改 CA，clearCa 也不清掉连接文件里的 CA', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const dir = makeTempDir('bundle-ca');
  const otherCa = writeConnectionFile(dir, pems.caB.certPem, 'other-ca.pem');
  const h = harness(bundledFor(be));
  h.m.start();
  const labelBefore = h.last().caLabel;
  expect(h.m.setCaFile(otherCa).ok).toBe(false);
  expect(h.last().caLabel).toBe(labelBefore);
  h.m.clearCa();
  expect(h.last().caLabel).toBe(labelBefore);
  await bundledLogin(h, be);
  expectUsedBackend(h, be);
  expect(h.store.saved.at(-1)?.caPem).toBe(be.ca);
});
