// 同一个测试文件共用一套后端和一个已登录的应用（p1c design.md 决策 14「界面层的提速」）。
//
//   let ui: SharedUi;
//   beforeAll(async () => { ui = await startSharedUi({ claude: loadRecording('single') }); });
//   afterAll(async () => { await ui?.close(); });
//   test('...', async () => {
//     const seq = createReplaySpawnSequence([loadRecording('bash')]);
//     ui.beginCase(seq);                 // 这个用例的回放；RPC 记录从这里开始算
//     // 在 ui.w 上新建对话、发消息……
//     ui.rpcs('session.open');           // 本用例里中转端收到的 session.open
//   });
//
// - 每个用例自己新建对话，不复用上一个用例的对话；
// - 测登录、重启、断线的用例不用它，自己 startUiBackend + launchDeepSea；
// - close() 先关应用再关后端；应用有页面错误时 close() 报错（launchDeepSea 的约定）。
import type { Page } from 'playwright';
import { CONNECTION_STATE_TEXT } from '../../src/main/agent-remote.ts';
import { ids } from '../ui/ids.ts';
import { startUiBackend } from './backend.ts';
import type { UiBackend, UiBackendOptions } from './backend.ts';
import { launchDeepSea } from './launch.ts';
import type { LaunchOptions, DeepSeaApp } from './launch.ts';
import type { TestAgentOptions } from '../../../packages/test-kit/src/index.ts';

/** 登录时等界面元素的期限。 */
const LOGIN_WAIT_MS = 15_000;

export interface SharedUi {
  readonly be: UiBackend;
  readonly deepsea: DeepSeaApp;
  /** 主窗口。 */
  readonly w: Page;
  /** 开始一个用例：换 claude 的回放，RPC 记录从这里开始算。 */
  beginCase(claude: TestAgentOptions['claude']): void;
  /** 本用例（最近一次 beginCase 之后）中转端收到的 RPC；给了 method 时只要这个方法的。 */
  rpcs(method?: string): Array<{ method: string; params: Record<string, unknown> }>;
  close(): Promise<void>;
}

export interface SharedUiOptions extends UiBackendOptions {
  /** 启动应用的其他选项；stubs.openDialog 由这里填（登录时选 CA）。 */
  launch?: Omit<LaunchOptions, 'stubs'>;
}

/** 在登录页填地址、子账号的用户名和密码，选 CA，登录，等到"已连接"。 */
export async function loginDeepSea(deepsea: DeepSeaApp, be: UiBackend): Promise<void> {
  const w = deepsea.window;
  await w.getByTestId(ids.login.page).waitFor({ state: 'visible', timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.url).fill(be.url, { timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.username).fill(be.username, { timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.password).fill(be.password, { timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.caPick).click({ timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.caPath).getByText(be.caPath).waitFor({ state: 'visible', timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.login.submit).click({ timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.main.shell).waitFor({ state: 'visible', timeout: LOGIN_WAIT_MS });
  await w.getByTestId(ids.main.connectionStatus).getByText(CONNECTION_STATE_TEXT.connected, { exact: true }).waitFor({ state: 'visible', timeout: LOGIN_WAIT_MS });
}

export async function startSharedUi(options: SharedUiOptions): Promise<SharedUi> {
  const { launch, ...backendOptions } = options;
  const be = await startUiBackend(backendOptions);
  let deepsea: DeepSeaApp | undefined;
  try {
    deepsea = await launchDeepSea({ ...launch, stubs: { openDialog: [be.caPath] } });
    await loginDeepSea(deepsea, be);
  } catch (err) {
    try {
      await deepsea?.close();
    } catch {
      // 以登录失败为准
    }
    await be.close();
    throw err;
  }
  const app = deepsea;
  let from = be.manager.rpcs.length;
  return {
    be,
    deepsea: app,
    w: app.window,
    beginCase(claude) {
      be.useClaude(claude);
      from = be.manager.rpcs.length;
    },
    rpcs(method) {
      return be.manager.rpcs
        .slice(from)
        .filter((r) => method === undefined || r.method === method)
        .map((r) => ({ method: r.method, params: (r.params ?? {}) as Record<string, unknown> }));
    },
    async close() {
      try {
        await app.close();
      } finally {
        await be.close();
      }
    },
  };
}
