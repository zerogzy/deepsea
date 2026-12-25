// launchDeepSea（p1c design.md 决策 14）：用 Playwright 的 _electron.launch 启动 buildOnce 打包好的应用。
//
//   const deepsea = await launchDeepSea({ stubs: { encryptionAvailable: false } });
//   await deepsea.window.getByTestId(ids.login.url).fill(be.url);
//   ...
//   await deepsea.close();   // 有页面错误或 console.error 时在这里报错
//
// - 每次都设 DEEPSEA_USERDATA（默认本次的临时目录），测试绝不写真实的 %APPDATA%；
// - 收集所有窗口的 pageerror 和 console.error，close() 时有就判失败；
// - stubs 在主进程里替换 Electron 的方法（stubs.cjs）；shell.openExternal 总是被替换，只记下调用；
// - Electron 进程按 PID 登记，测试文件结束时没关掉的由 test-kit 结束。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright';
import type { ElectronApplication, Page } from 'playwright';
import { makeTempDir, trackChild } from '../../../packages/test-kit/src/index.ts';
import { buildOnce, CLIENT_ROOT } from './build.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUBS = path.join(HERE, 'stubs.cjs');

export interface DeepSeaStubs {
  /** dialog.showOpenDialog 返回这些路径；null 或空数组表示取消。不给时不替换。 */
  openDialog?: string[] | null;
  /** dialog.showSaveDialog 返回这个路径；null 表示取消。不给时不替换。 */
  saveDialog?: string | null;
  /**
   * 系统通知总是被替换：show() 不真的弹出，记下 { title, body }（stubCalls 里的 Notification.show）。
   * 为 true 时 show() 之后发出 failed 事件（系统通知发不出来），否则发出 show 事件。
   * BrowserWindow.flashFrame 也总是记下参数（BrowserWindow.flashFrame），照常执行。
   */
  notificationFails?: boolean;
  /** 为 false 时 safeStorage.isEncryptionAvailable() 返回 false。 */
  encryptionAvailable?: false;
}

export interface StubCall {
  name: string;
  args: unknown[];
}

export interface LaunchOptions {
  /** 数据目录（DEEPSEA_USERDATA），默认新建一个临时目录；同一个目录再启动一次可以测"重启后"。 */
  userData?: string;
  stubs?: DeepSeaStubs;
  /** 额外的环境变量（DEEPSEA_USERDATA、DEEPSEA_TEST_STUBS、DEEPSEA_TEST_PID_FILE 不能被覆盖）。 */
  env?: Record<string, string>;
}

export interface DeepSeaApp {
  readonly app: ElectronApplication;
  /** 第一个窗口（主窗口）。 */
  readonly window: Page;
  readonly userData: string;
  /** 收集到的页面错误和 console.error。 */
  readonly errors: string[];
  /** 替换掉的方法被调用的记录。 */
  stubCalls(): Promise<StubCall[]>;
  /**
   * 应用主进程的 stdout 和 stderr（launch 返回之后收到的部分，按收到的顺序拼在一起；第 15 组「凭据不进日志和数据文件」）。
   * 两个管道之间的先后不保证：要看一行是否完整，用 stdout()、stderr()。
   * close() 等到两个流都结束才返回，之后读到的是完整的。
   */
  output(): Buffer;
  /** 只有 stdout 的部分（同 output()）。 */
  stdout(): Buffer;
  /** 只有 stderr 的部分（同 output()）。 */
  stderr(): Buffer;
  /** 关闭应用；有页面错误时报错。 */
  close(): Promise<void>;
}

/**
 * 启动应用加上等主窗口的总期限：要比界面层单个用例的 60 秒短，失败时还来得及结束进程。
 * launch 和 firstWindow 共用这一个期限：各给 30 秒时加起来等于用例期限，窗口一直不出来时用例先超时，进程留了下来。
 */
const LAUNCH_TIMEOUT_MS = 30_000;

function killFromPidFile(file: string): void {
  let pid: number;
  try {
    pid = Number(readFileSync(file, 'utf8'));
  } catch {
    return; // 进程没起来，或者还没跑到 stubs.cjs
  }
  if (Number.isInteger(pid) && pid > 0) killQuietly(pid);
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid);
  } catch {
    // 已经退出
  }
}

const ELECTRON_PATH = createRequire(path.join(CLIENT_ROOT, 'package.json'))('electron') as string;

/** 不交给应用的环境变量：会改变 Electron 的运行方式，或是 claude-remote 留下的开发开关。 */
// DEEPSEA_CONNECTION_FILE（安装包自带的连接信息，测试用）不从测试进程继承：要用的用例经 options.env 显式给
const DROPPED_ENV = ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'CR_SELFTEST', 'CR_USERDATA', 'NODE_OPTIONS', 'DEEPSEA_CONNECTION_FILE'];

export async function launchDeepSea(options: LaunchOptions = {}): Promise<DeepSeaApp> {
  const appDir = await buildOnce();
  const userData = options.userData ?? makeTempDir('userdata');
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !DROPPED_ENV.includes(k)) env[k] = v;
  Object.assign(env, options.env, {
    DEEPSEA_USERDATA: userData,
    DEEPSEA_TEST_STUBS: JSON.stringify(options.stubs ?? {}),
  });
  // launch 失败（例如主进程加载出错）时拿不到进程对象：stubs.cjs 一开始就把主进程的 PID 写进这个文件，按它结束自己启动的进程
  const pidFile = path.join(makeTempDir('electronpid'), 'electron.pid');
  env.DEEPSEA_TEST_PID_FILE = pidFile;
  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  let app: ElectronApplication;
  try {
    app = await _electron.launch({ executablePath: ELECTRON_PATH, args: ['-r', STUBS, appDir], env, cwd: appDir, timeout: LAUNCH_TIMEOUT_MS });
  } catch (err) {
    killFromPidFile(pidFile);
    throw err;
  }
  trackChild(app.process());
  // 主进程的 stdout、stderr：Playwright 以管道启动 Electron，这里另外接一份
  const outputChunks: Buffer[] = [];
  const streamChunks: [Buffer[], Buffer[]] = [[], []];
  const streamsEnded = [app.process().stdout, app.process().stderr].map(
    (s, i) =>
      new Promise<void>((resolve) => {
        if (s === null || s.readableEnded) {
          resolve();
          return;
        }
        s.on('data', (chunk: Buffer | string) => {
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          outputChunks.push(b);
          streamChunks[i as 0 | 1].push(b);
        });
        s.once('end', () => resolve());
        s.once('close', () => resolve());
      }),
  );
  const errors: string[] = [];
  const watched = new WeakSet<Page>();
  const watch = (page: Page): void => {
    if (watched.has(page)) return;
    watched.add(page);
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.stack ?? err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
    });
  };
  app.on('window', watch);
  for (const page of app.windows()) watch(page);
  let window: Page;
  try {
    window = await app.firstWindow({ timeout: Math.max(1, deadline - Date.now()) });
    watch(window);
    await window.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) });
  } catch (err) {
    killQuietly(app.process().pid ?? -1);
    throw err;
  }
  return {
    app,
    window,
    userData,
    errors,
    stubCalls: () => app.evaluate(() => (globalThis as { __deepseaTestStubCalls?: StubCall[] }).__deepseaTestStubCalls ?? []),
    output: () => Buffer.concat(outputChunks),
    stdout: () => Buffer.concat(streamChunks[0]),
    stderr: () => Buffer.concat(streamChunks[1]),
    async close() {
      await app.close();
      await Promise.all(streamsEnded);
      if (errors.length > 0) throw new Error(`应用里有页面错误：\n${errors.join('\n')}`);
    },
  };
}
