// 场景测试（集成层）：desktop-client「被管理端断开」四个场景的状态处理（p2-manager design.md 决策 16、17，tasks.md 18.4）。
// 界面上的提示和页面在 *.ui.test.ts；这里断言 ConnectionManager 的 view（phase、error、reclaimed）、保存的凭据、之后还连不连。
//
// 组装：ConnectionManager（connection-helpers.ts：内存里的 AuthStore、记下调用的 account-api）用子账号登录测试管理端
// （startUiBackend：子账号分到就绪的 vm-a，进程内中转端在线），连接经 be.appLink。
//
// 造数据：关闭码都在测试管理端上真实触发，并先断言管理端确实以这个码断开了这个子账号的连接（日志 clients_disconnected）：
// - 4001：经后台 API 停用子账号；
// - 4002：经后台 API 以 confirmName vm-a 收回（销毁）vm-a，之后用保存的凭据换票据 vm 为 null；
// - 4003（别处改了密码）：用同一个子账号另登录一次（另一台电脑的记住登录凭据），经 account-api changePassword 改密码，
//   之后用这台应用保存的凭据换票据回 401；
// - 4003（自己改了密码）：ConnectionManager.changePassword。
// "之后没有再发起连接"：停在登录页后等 NO_RECONNECT_WINDOW_MS（重连退避上限的好几倍），这段时间里没有再换票据，
// 管理端也没有新的 client_connected。
import { afterEach, expect, test } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';
import { recording } from './chat-recording.ts';
import { connectionApp, FAST, logCount, until } from './connection-helpers.ts';
import type { ConnectionApp } from './connection-helpers.ts';

const NEW_PASSWORD = 'deepsea-test-pass-2';
/** 看"之后没有再发起连接"的窗口：client-core 的重连退避上限（FAST.backoff.maxMs）的好几倍。 */
const NO_RECONNECT_WINDOW_MS = FAST.backoff.maxMs * 5;
/** 每个用例的期限：起后端和登录（约 1 秒）、触发关闭、等状态变化，再加上面的窗口。 */
const TEST_TIMEOUT_MS = 10_000;

let be: UiBackend | undefined;
let app: ConnectionApp | undefined;
afterEach(async () => {
  await app?.close().catch(() => {});
  app = undefined;
  await be?.close();
  be = undefined;
});

/** 起后端、登录到"已连接"。 */
async function connected(): Promise<{ be: UiBackend; app: ConnectionApp }> {
  be = await startUiBackend({ claude: recording('single') });
  app = connectionApp(be);
  await app.login();
  return { be, app };
}

/** 管理端以 code 断开过这个子账号（或这台 VM）的使用端连接。 */
function disconnectedWith(b: UiBackend, code: number): number {
  return logCount(b, 'clients_disconnected', (e) => e.code === code);
}

/** 等一段时间，断言这段时间里没有再换票据、管理端没有新的使用端连接。 */
async function expectNoMoreConnecting(b: UiBackend, a: ConnectionApp): Promise<void> {
  const tickets = a.api.calls.ticket;
  const conns = logCount(b, 'client_connected');
  await new Promise((r) => setTimeout(r, NO_RECONNECT_WINDOW_MS));
  expect(a.api.calls.ticket, '停下之后又换了票据').toBe(tickets);
  expect(logCount(b, 'client_connected'), '停下之后又连上了管理端').toBe(conns);
}

test('被管理端断开 / 账号被停用：4001 → 回到登录页，提示"账号已停用"；保存的凭据被删掉；之后没有再发起连接', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { be: b, app: a } = await connected();
  const s = await b.manager.adminSession();
  expect((await s.post(`/admin/api/sub-accounts/${b.subAccountId}/disable`)).status).toBe(204);
  // 前提：管理端以 4001 断开了这个子账号的连接
  await until(() => disconnectedWith(b, 4001) > 0, '管理端以 4001 断开');

  await until(() => a.last()?.phase === 'login', '回到登录页');
  expect(a.last()).toMatchObject({ phase: 'login', error: '账号已停用', url: b.url, username: b.username });
  expect(a.store.cleared).toBe(1);
  expect(a.store.current?.refreshToken).toBeNull();
  expect(a.m.client).toBeNull();
  await expectNoMoreConnecting(b, a);
  expect(a.last()?.phase).toBe('login');
});

test('被管理端断开 / VM 被收回：4002，之后换票据 vm 为 null → 显示没有分配 VM 的页面，标明"VM 已被收回"', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { be: b, app: a } = await connected();
  // 登录之前 start、setCa 本来就发出登录页的 view：只看收回之后的
  const viewsBefore = a.views.length;
  const s = await b.manager.adminSession();
  const res = await s.post(`/admin/api/vms/${b.vmId!}/destroy`, { confirmName: 'vm-a' });
  expect(res.status, `收回：${String(res.body?.error)}`).toBe(200);
  // 前提：管理端以 4002 断开了这台 VM 的使用端连接；之后用这台应用保存的凭据换票据，vm 为 null
  expect(disconnectedWith(b, 4002)).toBeGreaterThan(0);
  const refresh = a.store.saved[0]!.refreshToken;
  const t = await accountApi.ticket({ base: b.manager.clientApiBase, ca: b.ca }, refresh);
  expect(t).toMatchObject({ ok: true, vm: null });

  await until(() => a.last()?.phase === 'no_vm', '显示没有分配 VM 的页面');
  // "VM 已被收回"和"管理员还没有给你分配 VM"：no_vm 页面，reclaimed 为 true；凭据还在，不回登录页
  expect(a.last()).toMatchObject({ phase: 'no_vm', reclaimed: true });
  expect(a.store.cleared).toBe(0);
  expect(a.views.slice(viewsBefore).some((v) => v.phase === 'login')).toBe(false);
  // 收回之后换过票据（client-core 4002 后立即重连一次，取票据的结果 vm 为 null）
  expect(a.api.tickets.some((x) => x.result?.ok === true && x.result.vm === null)).toBe(true);
});

test('被管理端断开 / 别处改了密码：4003，之后换票据回 401 → 回到登录页，提示"登录已失效，请重新登录"；保存的凭据被删掉', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { be: b, app: a } = await connected();
  const mine = a.store.saved[0]!.refreshToken;
  // 另一台电脑：同一个子账号另登录一次，用它的凭据改密码
  const elsewhere = await b.manager.login(b.username, b.password);
  const r = await accountApi.changePassword({ base: b.manager.clientApiBase, ca: b.ca }, elsewhere, { oldPassword: b.password, newPassword: NEW_PASSWORD });
  expect(r.ok).toBe(true);
  // 前提：管理端以 4003 断开了这个子账号的连接；这台应用保存的凭据已经作废，换票据回 401
  await until(() => disconnectedWith(b, 4003) > 0, '管理端以 4003 断开');
  const t = await accountApi.ticket({ base: b.manager.clientApiBase, ca: b.ca }, mine);
  expect(t.ok ? 'ok' : t.status).toBe(401);

  await until(() => a.last()?.phase === 'login', '回到登录页');
  expect(a.last()).toMatchObject({ phase: 'login', error: '登录已失效，请重新登录', url: b.url, username: b.username });
  expect(a.store.cleared).toBe(1);
  expect(a.store.current?.refreshToken).toBeNull();
  // 4003 之后应用确实用保存的凭据重新换过票据，回的是 401
  expect(a.api.tickets.some((x) => x.refreshToken === mine && x.result?.ok === false && x.result.status === 401)).toBe(true);
  await expectNoMoreConnecting(b, a);
  expect(a.last()?.phase).toBe('login');
});

test('被管理端断开 / 自己改了密码：保存新凭据后 4003 → 用新凭据换到票据，重新连上，不回登录页', { timeout: TEST_TIMEOUT_MS }, async () => {
  const { be: b, app: a } = await connected();
  const oldRefresh = a.store.saved[0]!.refreshToken;
  const connectedBefore = logCount(b, 'client_connected');
  const viewsBefore = a.views.length;

  expect(await a.m.changePassword(b.password, NEW_PASSWORD, NEW_PASSWORD)).toEqual({ ok: true });
  // 先保存了管理端返回的新凭据
  expect(a.store.saved).toHaveLength(2);
  const newRefresh = a.store.saved[1]!.refreshToken;
  expect(newRefresh).toMatch(/^deepsea_rt_/);
  expect(newRefresh).not.toBe(oldRefresh);
  // 前提：管理端以 4003 断开了这个子账号的连接
  await until(() => disconnectedWith(b, 4003) > 0, '管理端以 4003 断开');

  // 用新凭据换到票据，重新连上（管理端多了一条 client_connected），一直没回登录页、凭据没被删
  await until(() => logCount(b, 'client_connected') > connectedBefore, '重新连上管理端');
  await until(() => a.last()?.phase === 'main' && a.last()?.state === 'connected', '界面回到已连接');
  expect(a.api.tickets.some((x) => x.refreshToken === newRefresh && x.result?.ok === true)).toBe(true);
  expect(a.views.slice(viewsBefore).some((v) => v.phase === 'login')).toBe(false);
  expect(a.store.cleared).toBe(0);
});
