// 场景测试（界面层）：desktop-client「必须用子账号登录」「记住登录的凭据加密保存」（p2-manager design.md 决策 17，tasks.md 18.4）。
// 取代 p1c 的「必须先登录」「登录信息加密保存」（REMOVED）：原来的首次启动、登录成功、地址不对、证书校验失败和五个保存的场景
// 按新需求改写（token 换成子账号的用户名、密码和记住登录的凭据），"token 不对"换成"密码不对""被锁定""账号已停用"。
//
// - 每个用例各自启动后端（测试管理端 + 子账号，默认分到 vm-a + 进程内中转端）和应用（login-helpers.ts 的 scenario）；
// - 只按 ids.ts 找元素；提示按规格原文（SPEC_TEXT）断言；
// - "没有保存登录信息"：关掉应用后数据目录下没有 AUTH_FILE；
// - "被锁定"：管理端用假时钟（startUiBackend 的 managerClock），测试直接对管理端连错 MAX_FAILURES 次锁上，再把时钟拨到
//   离解锁还有 600 秒，先断言管理端对登录确实回 423、retryAfterSec 为 600；
// - "账号已停用"：经后台 API 停用子账号，先断言管理端对登录确实回 403 disabled；
// - "地址不对"：地址指向测试自己起的一个只数连接的 TCP 监听（端口 0），之后断言它一个连接也没收到；
// - "保存的凭据被拒绝"：经后台 API 重置这个子账号的密码（它的记住登录凭据全部作废），先断言保存的凭据换票据回 401；
// - "退出登录"的"管理端收到 POST /client/api/logout"：管理端数据库里这个子账号唯一的一条记住登录凭据被作废
//   （logout 是唯一会只作废这一条、不发新凭据的请求）。
import net from 'node:net';
import { expect, test } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import { createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import { LOCK_MS, MAX_FAILURES } from '../../../../manager/src/accounts/throttle.ts';
import { AUTH_FILE } from '../../../src/main/auth-store.ts';
import { filesContaining, ids, listFiles, UI_WAIT_MS, visible } from './chat-helpers.ts';
import {
  expectConnected,
  expectLoginError,
  expectOnLoginPage,
  inputValue,
  logCount,
  loginOk,
  refreshRows,
  savedAuth,
  savedRefreshToken,
  scenario,
  SETTLE_MS,
  sleep,
  SPEC_TEXT,
  submitBackendLogin,
  submitLogin,
} from './login-helpers.ts';

/** 错的密码（假凭据）。 */
const WRONG_PASSWORD = 'deepsea-test-pass-wrong';
/** 规格「保存的文件里没有凭据和密码原文」里的密码。 */
const PLAIN_PASSWORD = 'deepsea-test-pass-plain';
/** 管理员重置后的密码（假凭据）。 */
const RESET_PASSWORD = 'deepsea-test-pass-reset';
/** 规格「被锁定」的 retryAfterSec。 */
const RETRY_AFTER_SEC = 600;

/** 一个只数连接、什么也不回的 TCP 监听（127.0.0.1，端口 0）。 */
async function countingListener(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
  let n = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    n++;
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    connections: () => n,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

// ---------- 必须用子账号登录 ----------

test('必须用子账号登录 / 首次启动', async () => {
  await scenario(async ({ launch }) => {
    const deepsea = await launch();
    // 数据目录是新建的临时目录，没有保存的登录信息
    expect(savedAuth(deepsea.userData)).toBeNull();
    await expectOnLoginPage(deepsea);
    const notice = deepsea.window.getByTestId(ids.login.recordNotice);
    await visible(notice);
    expect(await notice.first().textContent()).toContain(SPEC_TEXT.recordNotice);
  });
});

test('必须用子账号登录 / 登录成功', async () => {
  await scenario(async ({ be, launch }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(deepsea, be);
    expect(await deepsea.window.getByTestId(ids.login.page).count()).toBe(0);
  });
});

test('必须用子账号登录 / 密码不对', async () => {
  await scenario(async ({ be, launch, close }) => {
    const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
    await submitBackendLogin(deepsea, be, { password: WRONG_PASSWORD });
    await expectLoginError(deepsea, SPEC_TEXT.badPassword);
    await expectOnLoginPage(deepsea);
    await close(deepsea);
    expect(savedAuth(deepsea.userData), '数据目录里不应保存登录信息').toBeNull();
    expect(filesContaining(deepsea.userData, WRONG_PASSWORD)).toEqual([]);
  });
});

test('必须用子账号登录 / 被锁定', async () => {
  const clock = createFakeClock();
  await scenario(
    async ({ be, launch, close }) => {
      // 直接对管理端连错 MAX_FAILURES 次锁上，再把时钟拨到离解锁还有 RETRY_AFTER_SEC 秒
      const ep = { base: be.manager.clientApiBase, ca: be.ca };
      for (let i = 0; i < MAX_FAILURES; i++) await accountApi.login(ep, { username: be.username, password: WRONG_PASSWORD });
      await clock.advanceAsync(LOCK_MS - RETRY_AFTER_SEC * 1000);
      // 前提：管理端对登录（密码对也一样）回 423、retryAfterSec 为 600
      expect(await accountApi.login(ep, { username: be.username, password: be.password })).toMatchObject({ ok: false, status: 423, retryAfterSec: RETRY_AFTER_SEC });

      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await submitBackendLogin(deepsea, be);
      await expectLoginError(deepsea, SPEC_TEXT.locked600);
      await expectOnLoginPage(deepsea);
      await close(deepsea);
      expect(savedAuth(deepsea.userData), '数据目录里不应保存登录信息').toBeNull();
    },
    { withVm: false, managerClock: clock },
  );
});

test('必须用子账号登录 / 账号已停用', async () => {
  await scenario(
    async ({ be, launch, close }) => {
      const s = await be.manager.adminSession();
      expect((await s.post(`/admin/api/sub-accounts/${be.subAccountId}/disable`)).status).toBe(204);
      // 前提：管理端对登录回 403 disabled
      expect(await accountApi.login({ base: be.manager.clientApiBase, ca: be.ca }, { username: be.username, password: be.password })).toMatchObject({ ok: false, status: 403, error: 'disabled' });

      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await submitBackendLogin(deepsea, be);
      await expectLoginError(deepsea, SPEC_TEXT.disabled);
      await expectOnLoginPage(deepsea);
      await close(deepsea);
      expect(savedAuth(deepsea.userData), '数据目录里不应保存登录信息').toBeNull();
    },
    { withVm: false },
  );
});

test('必须用子账号登录 / 地址不对', async () => {
  await scenario(async ({ be, launch }) => {
    const listener = await countingListener();
    try {
      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      const loginsBefore = logCount(be, 'sub_account_login');
      const badUrls = [`ws://localhost:${listener.port}/client`, `https://localhost:${listener.port}/client`];
      for (const [i, url] of badUrls.entries()) {
        // 第一次填时选 CA；之后 CA 还在，只改地址
        await submitLogin(deepsea, { url, username: be.username, password: be.password, caPath: i === 0 ? be.caPath : null });
        await expectLoginError(deepsea, SPEC_TEXT.badUrl);
        await expectOnLoginPage(deepsea);
        await sleep(SETTLE_MS);
        // 不发起连接：这个地址上一个连接也没有，管理端也没有登录
        expect(listener.connections(), `填 ${url} 后不应发起连接`).toBe(0);
        expect(logCount(be, 'sub_account_login')).toBe(loginsBefore);
      }
    } finally {
      await listener.close();
    }
  });
});

test('必须用子账号登录 / 证书校验失败', async () => {
  await scenario(async ({ be, launch, close }) => {
    // 不给 openDialog 桩、不点选 CA：用系统自带的根证书，测试 CA 签的证书校验不过
    const deepsea = await launch();
    await submitBackendLogin(deepsea, be, { caPath: null });
    await expectLoginError(deepsea, SPEC_TEXT.tls);
    await expectOnLoginPage(deepsea);
    await close(deepsea);
    expect(savedAuth(deepsea.userData), '数据目录里不应保存登录信息').toBeNull();
    expect(filesContaining(deepsea.userData, be.password)).toEqual([]);
  });
});

// ---------- 记住登录的凭据加密保存 ----------

test('记住登录的凭据加密保存 / 保存的文件里没有凭据和密码原文', async () => {
  await scenario(
    async ({ be, launch, close }) => {
      expect(be.password).toBe(PLAIN_PASSWORD);
      const deepsea = await launch({ stubs: { openDialog: [be.caPath] } });
      await loginOk(deepsea, be);
      // 管理端发给它的凭据原文（在应用里解开 auth.json 保存的那份），用来在文件里找
      const refresh = await savedRefreshToken(deepsea);
      await close(deepsea);
      // 登录信息确实保存了（否则"找不到"不说明问题）
      expect(savedAuth(deepsea.userData)).not.toBeNull();
      expect(listFiles(deepsea.userData).length).toBeGreaterThan(0);
      expect(filesContaining(deepsea.userData, PLAIN_PASSWORD), '数据目录里有密码原文').toEqual([]);
      expect(filesContaining(deepsea.userData, refresh), '数据目录里有凭据原文').toEqual([]);
      expect(filesContaining(deepsea.userData, 'deepsea_rt_'), '数据目录里有 deepsea_rt_ 开头的串').toEqual([]);
    },
    { password: PLAIN_PASSWORD },
  );
});

test('记住登录的凭据加密保存 / 重启后自动连接', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    await close(first);

    const second = await launch({ userData: first.userData });
    await expectConnected(second);
    expect(await second.window.getByTestId(ids.login.page).count()).toBe(0);
  });
});

test('记住登录的凭据加密保存 / 退出登录', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    // 前提：管理端只有这一条记住登录凭据，还没作废
    expect(refreshRows(be)).toEqual([{ revoked: false }]);

    await first.window.getByTestId(ids.main.logout).click({ timeout: UI_WAIT_MS });
    await expectOnLoginPage(first);
    // 管理端收到了 logout：这条凭据被作废，也没有发新的
    await expect.poll(() => JSON.stringify(refreshRows(be)), { timeout: UI_WAIT_MS }).toBe(JSON.stringify([{ revoked: true }]));
    // 地址和用户名已填好、密码为空
    const w = first.window;
    expect(await inputValue(w, ids.login.url)).toBe(be.url);
    expect(await inputValue(w, ids.login.username)).toBe(be.username);
    expect(await inputValue(w, ids.login.password)).toBe('');
    await close(first);
    expect(savedAuth(first.userData), `${AUTH_FILE} 里不应再有凭据`).not.toHaveProperty('refreshEnc');

    const connectedBefore = logCount(be, 'client_connected');
    const second = await launch({ userData: first.userData });
    await expectOnLoginPage(second);
    // 不会过一会儿自动连上进入主界面
    await sleep(SETTLE_MS);
    await expectOnLoginPage(second);
    expect(logCount(be, 'client_connected')).toBe(connectedBefore);
  });
});

test('记住登录的凭据加密保存 / 保存的凭据被拒绝', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { openDialog: [be.caPath] } });
    await loginOk(first, be);
    const refresh = await savedRefreshToken(first);
    await close(first);

    // 管理员重置了这个子账号的密码：它的记住登录凭据全部作废
    const s = await be.manager.adminSession();
    expect((await s.post(`/admin/api/sub-accounts/${be.subAccountId}/reset-password`, { password: RESET_PASSWORD })).status).toBe(204);
    // 前提：保存的凭据换票据回 401
    const t = await accountApi.ticket({ base: be.manager.clientApiBase, ca: be.ca }, refresh);
    expect(t.ok ? 'ok' : t.status).toBe(401);

    const second = await launch({ userData: first.userData });
    await expectLoginError(second, SPEC_TEXT.loginExpired);
    await expectOnLoginPage(second);
    await close(second);
    // 保存的凭据被删掉（地址、用户名留着）
    const saved = savedAuth(first.userData);
    expect(saved, `${AUTH_FILE} 应还在（地址和用户名照常保存）`).not.toBeNull();
    expect(saved).not.toHaveProperty('refreshEnc');
    expect(saved).not.toHaveProperty('expiresAt');

    // 再启动时直接显示登录页，不再自动连接
    const connectedBefore = logCount(be, 'client_connected');
    const third = await launch({ userData: first.userData });
    await expectOnLoginPage(third);
    await sleep(SETTLE_MS);
    await expectOnLoginPage(third);
    expect(logCount(be, 'client_connected')).toBe(connectedBefore);
  });
});

test('记住登录的凭据加密保存 / 系统加密存储不可用', async () => {
  await scenario(async ({ be, launch, close }) => {
    const first = await launch({ stubs: { encryptionAvailable: false, openDialog: [be.caPath] } });
    await loginOk(first, be);
    await close(first);
    // 登录信息照常保存（地址），只是没有凭据字段；任何文件里都没有凭据原文（加密不可用时只可能存原文）
    const saved = savedAuth(first.userData);
    expect(saved, `数据目录下应有 ${AUTH_FILE}（地址和用户名照常保存）`).not.toBeNull();
    expect(saved!.url).toBe(be.url);
    expect(saved, `${AUTH_FILE} 里不应有保存的凭据`).not.toHaveProperty('refreshEnc');
    expect(filesContaining(first.userData, 'deepsea_rt_'), '数据目录里有 deepsea_rt_ 开头的串').toEqual([]);
    expect(filesContaining(first.userData, be.password), '数据目录里有密码原文').toEqual([]);

    const connectedBefore = logCount(be, 'client_connected');
    const second = await launch({ userData: first.userData, stubs: { encryptionAvailable: false } });
    await expectOnLoginPage(second);
    await sleep(SETTLE_MS);
    await expectOnLoginPage(second);
    expect(logCount(be, 'client_connected')).toBe(connectedBefore);
    await close(second);

    // 加密存储恢复可用后再启动，仍然显示登录页、不连接：数据目录里确实没有任何能用的凭据（不只是解不开）
    const third = await launch({ userData: first.userData });
    await expectOnLoginPage(third);
    await sleep(SETTLE_MS);
    await expectOnLoginPage(third);
    expect(logCount(be, 'client_connected')).toBe(connectedBefore);
  });
});
