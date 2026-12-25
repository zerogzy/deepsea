// 场景测试（界面层）：desktop-client「安装包自带连接信息」（p3b-vm-access design.md 决策 11，tasks.md 18.2）里只有界面层才看得到的
// 两项：「只填用户名和密码」（登录页上有哪些项、填用户名密码就能登录）和「连接文件损坏」（整页提示、没有登录表单、不连接）。
// 其余场景（退出登录之后、换了新的安装包、没有连接文件、三种损坏的判定）在 bundled-connection.int.test.ts 和
// client-package/connection-file.test.ts。界面层这条需求只留这两个用例。
//
// - 连接文件经环境变量 DEEPSEA_CONNECTION_FILE 交给没打包的应用（launchDeepSea 的 env；测试进程自己的这个变量不传下去）；
// - 每个用例各自启动后端（login-helpers.ts 的 scenario：测试管理端 + 分到 vm-a 的子账号）和应用；只按 ids.ts 找元素；
// - 「只填用户名和密码」：连接文件是 {v:1, url: be.url, caPem: be.ca}；不给 stubs.openDialog（没有选 CA 的入口，也用不着）；
// - 「连接文件损坏」：url 是 ws://127.0.0.1:<端口>/client，端口是测试起的只数连接的 TCP 监听（端口 0）；等 SETTLE_MS 后
//   断言它一个连接也没收到。
import { expect, test } from 'vitest';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { countingListener, writeConnectionFile } from './bundle-helpers.ts';
import { expectText, ids, UI_WAIT_MS, visible } from './chat-helpers.ts';
import { expectConnected, scenario, SETTLE_MS, sleep, SPEC_TEXT } from './login-helpers.ts';

/** 规格原文。 */
const BROKEN_TEXT = '安装包里的连接信息损坏，请向管理员重新要一份安装包';

test('安装包自带连接信息 / 只填用户名和密码：登录页只有用户名、密码和"会话内容会被记录"，没有网关地址和 CA 证书；填用户名密码登录后进入主界面、已连接', async () => {
  await scenario(async ({ be, launch }) => {
    const dir = makeTempDir('bundle-ui');
    const file = writeConnectionFile(dir, { v: 1, url: be.url, caPem: be.ca });
    const deepsea = await launch({ env: { DEEPSEA_CONNECTION_FILE: file } });
    const w = deepsea.window;
    await visible(w.getByTestId(ids.login.page));
    await visible(w.getByTestId(ids.login.username));
    await visible(w.getByTestId(ids.login.password));
    const notice = w.getByTestId(ids.login.recordNotice);
    await visible(notice);
    expect(await notice.first().textContent()).toContain(SPEC_TEXT.recordNotice);
    for (const id of [ids.login.url, ids.login.caPick, ids.login.caPath, ids.login.caClear]) {
      expect(await w.getByTestId(id).count(), `带连接文件的登录页上不应有 ${id}`).toBe(0);
    }
    expect(await w.getByTestId(ids.bundleBroken.page).count()).toBe(0);

    await w.getByTestId(ids.login.username).fill(be.username, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.login.password).fill(be.password, { timeout: UI_WAIT_MS });
    await w.getByTestId(ids.login.submit).click({ timeout: UI_WAIT_MS });
    await expectConnected(deepsea);
    expect(await w.getByTestId(ids.login.page).count()).toBe(0);
  });
});

test('安装包自带连接信息 / 连接文件损坏：url 以 ws:// 开头时整页显示"安装包里的连接信息损坏，请向管理员重新要一份安装包"，没有用户名和密码的输入框，不发起连接', async () => {
  const listener = await countingListener();
  try {
    await scenario(async ({ be, launch }) => {
      const dir = makeTempDir('bundle-ui');
      const file = writeConnectionFile(dir, { v: 1, url: `ws://127.0.0.1:${listener.port}/client`, caPem: be.ca });
      const deepsea = await launch({ env: { DEEPSEA_CONNECTION_FILE: file } });
      const w = deepsea.window;
      await visible(w.getByTestId(ids.bundleBroken.page));
      await expectText(w.getByTestId(ids.bundleBroken.message), (t) => t.includes(BROKEN_TEXT), `应提示"${BROKEN_TEXT}"`);
      for (const id of [ids.login.page, ids.login.username, ids.login.password, ids.login.url, ids.main.shell]) {
        expect(await w.getByTestId(id).count(), `连接信息损坏的页面上不应有 ${id}`).toBe(0);
      }
      await sleep(SETTLE_MS);
      expect(listener.connections(), '不应向连接文件里的地址发起连接').toBe(0);
      expect(await w.getByTestId(ids.login.page).count()).toBe(0);
    });
  } finally {
    await listener.close();
  }
});
