// 测试管理端（p2-manager design.md 决策 18「测试管理端」）。
//
// startTestManager：在 moor-test-* 临时目录里 init（跳过 icacls），三个入口都监听 127.0.0.1:0，中转端入口证书的
// 其他主机名里加 localhost（端到端测试的反向隧道连的是 localhost）；进程内调 startManager，可以注入假的建 VM 接口
// 和假时钟。日志收在内存里。
//
// 管理员默认是 TEST_ADMIN_USERNAME / TEST_ADMIN_PASSWORD（测试用的假密码）。
// 后台登录、建子账号、建 VM、markReady、分配、取票据这些辅助函数，在实现对应 API 的组里加上（第 5–8 组）。
import { rmSync } from 'node:fs';
import path from 'node:path';
import { startManager } from '../../../manager/src/app.ts';
import type { ManagerApp } from '../../../manager/src/app.ts';
import type { Clock } from '../../../manager/src/clock.ts';
import { initDataDir } from '../../../manager/src/data-dir.ts';
import { createLogger } from '../../../manager/src/log.ts';
import { makeTempDir } from './temp.ts';
import type { Settings } from '../../../manager/src/settings.ts';
import type { Store } from '../../../manager/src/store/index.ts';
import type { VmProvider } from '../../../manager/src/vm/provider.ts';

export const TEST_ADMIN_USERNAME = 'admin';
export const TEST_ADMIN_PASSWORD = 'moor-test-admin-pass';

export interface TestManagerOptions {
  /** 建 VM 的接口，默认不传（startManager 用 UnavailableProvider）。 */
  provider?: VmProvider;
  clock?: Clock;
  /** 覆盖设置的初始值（三个入口的 host 和 port 默认是 127.0.0.1 和 0）。 */
  settings?: Partial<Settings>;
  admin?: { username: string; password: string };
}

export interface TestManager {
  /** 数据目录（moor-test-* 临时目录）。 */
  readonly dir: string;
  /** 数据目录里 CA 证书的 PEM，连两个 HTTPS 入口时作为 ca 传入。 */
  readonly ca: string;
  /** wss://localhost:<端口>/agent */
  readonly agentUrl: string;
  /** wss://localhost:<端口>/client */
  readonly clientUrl: string;
  /** https://localhost:<端口>（使用端入口，子账号 API 在 /client/api/ 下） */
  readonly clientBaseUrl: string;
  /** http://127.0.0.1:<端口> */
  readonly adminUrl: string;
  readonly admin: { username: string; password: string };
  /** 当前的 startManager 句柄（restart 后换成新的）。 */
  readonly app: ManagerApp;
  readonly store: Store;
  /** 管理端写出的日志行（每行一条 JSON），restart 后接着记。 */
  readonly logLines: string[];
  logs(): Array<Record<string, unknown>>;
  waitForLog(event: string, predicate?: (entry: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** 关掉再用同一个数据目录起来（端口重新分配，除非设置里写了固定端口）。 */
  restart(): Promise<void>;
  /** 关掉管理端，删掉数据目录。 */
  stop(): Promise<void>;
}

/** waitForLog 的默认期限。 */
const LOG_WAIT_MS = 5000;

export async function startTestManager(opts: TestManagerOptions = {}): Promise<TestManager> {
  const root = makeTempDir('manager');
  // makeTempDir 会在目录里写 pid 文件，数据目录用下面一层
  const dir = path.join(root, 'data');
  const admin = opts.admin ?? { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD };
  const settings: Partial<Settings> = {
    'agentEntry.host': '127.0.0.1',
    'agentEntry.port': 0,
    'agentEntry.extraHostnames': ['localhost'],
    'clientEntry.host': '127.0.0.1',
    'clientEntry.port': 0,
    'admin.port': 0,
    ...opts.settings,
  };
  await initDataDir({ dataDir: dir, username: admin.username, password: admin.password, skipAcl: true, settings });

  const logLines: string[] = [];
  const logWaiters = new Set<() => void>();
  const logger = createLogger((line) => {
    logLines.push(line);
    for (const w of [...logWaiters]) w();
  });
  const parseLogs = (): Array<Record<string, unknown>> =>
    logLines.flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
  const start = (): Promise<ManagerApp> =>
    startManager({
      dataDir: dir,
      logger,
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
      ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
    });

  let app = await start();
  let stopped = false;
  const tm: TestManager = {
    dir,
    get ca() {
      return app.ca;
    },
    get agentUrl() {
      return `wss://localhost:${app.agentEntry.port}/agent`;
    },
    get clientUrl() {
      return `wss://localhost:${app.clientEntry.port}/client`;
    },
    get clientBaseUrl() {
      return `https://localhost:${app.clientEntry.port}`;
    },
    get adminUrl() {
      return `http://127.0.0.1:${app.admin.port}`;
    },
    admin,
    get app() {
      return app;
    },
    get store() {
      return app.store;
    },
    logLines,
    logs: parseLogs,
    waitForLog(event, predicate = () => true, timeoutMs = LOG_WAIT_MS) {
      return new Promise((resolve, reject) => {
        const check = (): boolean => {
          const hit = parseLogs().find((e) => e.event === event && predicate(e));
          if (hit === undefined) return false;
          done();
          resolve(hit);
          return true;
        };
        const timer = setTimeout(() => {
          done();
          reject(new Error(`no log "${event}" within ${timeoutMs} ms`));
        }, timeoutMs);
        const waiter = (): void => void check();
        const done = (): void => {
          clearTimeout(timer);
          logWaiters.delete(waiter);
        };
        if (!check()) logWaiters.add(waiter);
      });
    },
    async restart() {
      await app.close();
      app = await start();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await app.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return tm;
}
