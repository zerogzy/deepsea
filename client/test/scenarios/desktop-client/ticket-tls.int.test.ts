// 场景测试（集成层）：desktop-client「重连时证书校验失败要说明原因」（p3b-vm-access design.md 决策 11，tasks.md 18.2）。
// 断言 ConnectionManager 的 view（phase、state、stateText）和保存的登录信息；状态文字只在 connectionStateText 一处拼，
// 这里断言 stateText 等于 connectionStateText(state, 是否证书校验失败)，同时按规格原文断言含 / 不含"证书校验失败"。
// connectionStateText 本身的单元断言也放在这个文件里。
//
// 组装：startUiBackend（测试管理端 + 分到 vm-a 的子账号 + 进程内中转端），应用经 be.appLink 连 be.url；ConnectionManager 用
// connection-helpers.ts 的 memoryStore 和 FAST 退避，子账号 API 用 bundle-helpers.ts 的 switchableApi：ticket 按 api.mode
// 抛 new AccountApiError('tls', …)、new AccountApiError('network', …)，或照常转给真的 account-api。
//
// 造数据：
// - 断开：mode 先换成 tls / network，再 be.appLink.dropAll()：客户端立刻发现断开、重连，重连前换票据就失败（替身在发请求之前
//   抛出，所以不用 blackhole 挂住请求）；"每次换票据都是证书校验失败"：断开之后至少 MIN_FAILED_TICKETS 次换票据都抛 tls；
// - 「启动时证书校验失败」：memoryStore 里存着有效的登录信息（测试直接对管理端用 be 的子账号登录拿到的真凭据，地址 be.url、
//   CA be.ca），mode 一开始就是 tls；另一个用例不用替身抛错，保存的 CA 换成测试里生成的另一张 CA（testPems().caB），
//   真的 TLS 校验失败（先断言替身记下的确实是 account-api 抛的 kind 为 tls 的错误）；
// - "数据目录里保存的登录信息还在"：store 没被 clearToken，current.refreshToken 仍是登录时保存的那个；
// - "不显示登录页"：断开（或启动）之后发出的每个 view 的 phase 都不是 'login'。
import { afterEach, beforeAll, describe, expect, test } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { CONNECTION_STATE_TEXT } from '../../../src/main/agent-remote.ts';
import type { ConnectionState } from '../../../src/main/agent-remote.ts';
import type { SavedAuth } from '../../../src/main/auth-store.ts';
import { ConnectionManager, connectionStateText, TLS_STATE_SUFFIX } from '../../../src/main/connection.ts';
import type { ConnectionView } from '../../../src/main/connection.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';
import { switchableApi, testPems } from './bundle-helpers.ts';
import type { SwitchApi, TestPems } from './bundle-helpers.ts';
import { recording } from './chat-recording.ts';
import { FAST, memoryStore, until } from './connection-helpers.ts';
import type { MemoryStore } from './connection-helpers.ts';

/** 规格原文。 */
const SPEC = {
  tls: '证书校验失败',
  reconnectingTls: '连接断开，正在重连（证书校验失败）',
  reconnecting: '连接断开，正在重连',
  connected: '已连接',
} as const;
/** "之后每次换票据都失败"：断开之后至少看到这么多次失败的换票据（FAST 退避下几百毫秒内）。 */
const MIN_FAILED_TICKETS = 3;
/** 每个用例的期限：起后端和登录（约 1 秒）、断开、等几次退避重试和状态变化。 */
const TEST_TIMEOUT_MS = 15_000;

let pems: TestPems;
beforeAll(async () => {
  pems = await testPems();
});

let be: UiBackend | undefined;
let manager: ConnectionManager | undefined;
afterEach(async () => {
  await manager?.close().catch(() => {});
  manager = undefined;
  await be?.close();
  be = undefined;
});

interface Harness {
  m: ConnectionManager;
  store: MemoryStore;
  api: SwitchApi;
  views: ConnectionView[];
  view(): ConnectionView;
}

function harness(initial: SavedAuth | null = null): Harness {
  const store = memoryStore(initial);
  const api = switchableApi();
  const m = new ConnectionManager({ store, accountApi: api, clientOptions: FAST });
  manager = m;
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  return { m, store, api, views, view: () => m.view() };
}

/** 起后端，用 be 的地址、CA、子账号登录，等到已连接。 */
async function connected(): Promise<{ b: UiBackend; h: Harness; refreshToken: string }> {
  be = await startUiBackend({ claude: recording('single') });
  const b = be;
  const h = harness();
  h.m.start();
  h.m.setCa(b.caPath, b.ca);
  expect(await h.m.login(b.url, b.username, b.password)).toEqual({ ok: true });
  await until(() => h.view().phase === 'main' && h.view().state === 'connected', '登录后进入主界面、已连接');
  const refreshToken = h.store.current?.refreshToken;
  expect(typeof refreshToken).toBe('string');
  return { b, h, refreshToken: refreshToken! };
}

/** 从第 from 次换票据起，失败（抛出 kind）的次数。 */
function failedSince(h: Harness, from: number, kind: 'tls' | 'network'): number {
  return h.api.tickets.slice(from).filter((t) => t.outcome !== undefined && 'thrown' in t.outcome && t.outcome.thrown === kind).length;
}

/** 保存的登录信息还在：没有 clearToken，凭据仍是 refreshToken。 */
function expectSavedKept(h: Harness, refreshToken: string): void {
  expect(h.store.cleared, '不应删掉保存的登录信息').toBe(0);
  expect(h.store.current?.refreshToken).toBe(refreshToken);
}

/** 测试直接对管理端（不经 appLink）用 be 的子账号登录，拿到真的记住登录的凭据。 */
async function realRefresh(b: UiBackend): Promise<{ refreshToken: string; expiresAt: string }> {
  const r = await accountApi.login({ base: b.manager.clientApiBase, ca: b.ca }, { username: b.username, password: b.password });
  if (!r.ok) throw new Error(`deepsea-test: 准备凭据时登录失败（${r.status} ${r.error}）`);
  return { refreshToken: r.refreshToken, expiresAt: r.expiresAt };
}

// ---------- connectionStateText ----------

describe('connectionStateText', () => {
  const states: ConnectionState[] = ['connecting', 'connected', 'reconnecting', 'agent_offline', 'auth_failed', 'closed'];

  test('重连时证书校验失败要说明原因：没有证书问题时就是原来的状态文字，有时后面加"（证书校验失败）"', () => {
    expect(TLS_STATE_SUFFIX).toBe('（证书校验失败）');
    for (const s of states) {
      expect(connectionStateText(s, false)).toBe(CONNECTION_STATE_TEXT[s]);
      expect(connectionStateText(s, true)).toBe(CONNECTION_STATE_TEXT[s] + TLS_STATE_SUFFIX);
    }
  });

  test('重连时证书校验失败要说明原因 / 重连时证书校验失败：重连时的文字是"连接断开，正在重连（证书校验失败）"', () => {
    expect(connectionStateText('reconnecting', true)).toBe(SPEC.reconnectingTls);
    expect(connectionStateText('reconnecting', false)).toBe(SPEC.reconnecting);
  });
});

// ---------- 场景 ----------

test('重连时证书校验失败要说明原因 / 重连时证书校验失败：断开后每次换票据都是证书校验失败，显示"连接断开，正在重连（证书校验失败）"，不回登录页，保存的登录信息还在', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { b, h, refreshToken } = await connected();
  const from = h.api.tickets.length;
  const viewsFrom = h.views.length;
  h.api.mode = 'tls';
  b.appLink.dropAll();
  await until(() => failedSince(h, from, 'tls') >= MIN_FAILED_TICKETS, `断开后至少 ${MIN_FAILED_TICKETS} 次换票据证书校验失败`);
  await until(() => h.view().state === 'reconnecting' && h.view().stateText.includes(SPEC.tls), '连接状态带上"证书校验失败"');
  const v = h.view();
  expect(v.phase).toBe('main');
  expect(v.stateText).toBe(connectionStateText('reconnecting', true));
  expect(v.stateText).toBe(SPEC.reconnectingTls);
  // 一直在重试：等一会儿还有新的换票据
  const n = h.api.tickets.length;
  await until(() => h.api.tickets.length > n, '继续自动重试');
  expect(h.views.slice(viewsFrom).filter((x) => x.phase === 'login'), '不应回登录页').toEqual([]);
  expect(h.view().stateText).toBe(SPEC.reconnectingTls);
  expectSavedKept(h, refreshToken);
});

test('重连时证书校验失败要说明原因 / 启动时证书校验失败：保存着登录信息，启动后换票据证书校验失败，连接状态里有"证书校验失败"，不显示登录页，保存的登录信息还在', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const b = be;
  const { refreshToken, expiresAt } = await realRefresh(b);
  const h = harness({ url: b.url, caPem: b.ca, username: b.username, refreshToken, expiresAt });
  h.api.mode = 'tls';
  h.m.start();
  await until(() => failedSince(h, 0, 'tls') >= MIN_FAILED_TICKETS, `至少 ${MIN_FAILED_TICKETS} 次换票据证书校验失败`);
  await until(() => h.view().stateText.includes(SPEC.tls), '连接状态带上"证书校验失败"');
  const v = h.view();
  expect(v.phase).not.toBe('login');
  expect(v.stateText).toBe(connectionStateText(v.state, true));
  expect(h.views.filter((x) => x.phase === 'login'), '不应显示登录页').toEqual([]);
  expectSavedKept(h, refreshToken);
});

test('重连时证书校验失败要说明原因 / 启动时证书校验失败：保存的 CA 不是管理端的，真的 TLS 校验失败，同样带上"证书校验失败"，保存的登录信息还在', { timeout: TEST_TIMEOUT_MS }, async () => {
  be = await startUiBackend({ claude: recording('single') });
  const b = be;
  const { refreshToken, expiresAt } = await realRefresh(b);
  const h = harness({ url: b.url, caPem: pems.caB.certPem, username: b.username, refreshToken, expiresAt });
  h.m.start();
  // 前提：换票据真的因为证书校验失败（account-api 抛 kind 为 tls 的错误）
  await until(() => failedSince(h, 0, 'tls') >= 2, '至少 2 次换票据证书校验失败（真的 TLS）');
  await until(() => h.view().stateText.includes(SPEC.tls), '连接状态带上"证书校验失败"');
  const v = h.view();
  expect(v.phase).not.toBe('login');
  expect(v.stateText).toBe(connectionStateText(v.state, true));
  expect(h.views.filter((x) => x.phase === 'login'), '不应显示登录页').toEqual([]);
  expectSavedKept(h, refreshToken);
});

test('重连时证书校验失败要说明原因 / 证书恢复后自动连上：换票据恢复成功后自动连上，显示"已连接"，没有"证书校验失败"', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { b, h, refreshToken } = await connected();
  const from = h.api.tickets.length;
  h.api.mode = 'tls';
  b.appLink.dropAll();
  await until(() => failedSince(h, from, 'tls') >= MIN_FAILED_TICKETS && h.view().stateText === SPEC.reconnectingTls, '进入"连接断开，正在重连（证书校验失败）"');

  h.api.mode = 'pass';
  await until(() => h.view().state === 'connected', '恢复后自动连上');
  const v = h.view();
  expect(v.phase).toBe('main');
  expect(v.stateText).toBe(connectionStateText('connected', false));
  expect(v.stateText).toBe(SPEC.connected);
  expect(v.stateText).not.toContain(SPEC.tls);
  expectSavedKept(h, refreshToken);
});

test('重连时证书校验失败要说明原因 / 普通的断线照旧：断开后换票据连不上管理端，显示"连接断开，正在重连"，没有"证书校验失败"', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { b, h, refreshToken } = await connected();
  const from = h.api.tickets.length;
  const viewsFrom = h.views.length;
  h.api.mode = 'network';
  b.appLink.dropAll();
  await until(() => failedSince(h, from, 'network') >= MIN_FAILED_TICKETS && h.view().state === 'reconnecting', `断开后至少 ${MIN_FAILED_TICKETS} 次换票据连不上`);
  const v = h.view();
  expect(v.phase).toBe('main');
  expect(v.stateText).toBe(connectionStateText('reconnecting', false));
  expect(v.stateText).toBe(SPEC.reconnecting);
  expect(h.views.slice(viewsFrom).some((x) => x.stateText.includes(SPEC.tls)), '不应出现"证书校验失败"').toBe(false);
  expectSavedKept(h, refreshToken);
});

test('重连时证书校验失败要说明原因 / 普通的断线照旧：先是证书校验失败、之后换成连不上管理端，"证书校验失败"的说明消失', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { b, h, refreshToken } = await connected();
  const from = h.api.tickets.length;
  h.api.mode = 'tls';
  b.appLink.dropAll();
  await until(() => failedSince(h, from, 'tls') >= MIN_FAILED_TICKETS && h.view().stateText === SPEC.reconnectingTls, '进入"连接断开，正在重连（证书校验失败）"');

  const netFrom = h.api.tickets.length;
  h.api.mode = 'network';
  await until(() => failedSince(h, netFrom, 'network') >= 1 && h.view().stateText === SPEC.reconnecting, '换成连不上管理端后说明消失');
  const v = h.view();
  expect(v.phase).toBe('main');
  expect(v.state).toBe('reconnecting');
  expect(v.stateText).toBe(connectionStateText('reconnecting', false));
  expectSavedKept(h, refreshToken);
});
