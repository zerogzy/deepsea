// ConnectionManager 的集成层场景测试（ticket-*.int.test.ts、closed-by-manager.int.test.ts，p2-manager tasks.md 18.4）共用的准备。
//
//   const be = await startUiBackend({ claude: recording('single') });  // 测试管理端 + 分到 vm-a 的子账号 + 进程内中转端
//   const app = connectionApp(be);                                    // ConnectionManager：内存里的 AuthStore、记下调用的 account-api
//   await app.login();                                                // start、选 CA、用子账号登录、等到"已连接"
//   app.views / app.store / app.api.calls                             // 界面状态的变化、保存的凭据、子账号 API 的调用
//   await app.close();
//
// - 连接地址是 be.url（经 be.appLink），握手和 /client/api/* 都走它；
// - ConnectionManager 的接口见 client/src/main/connection.ts（18.2 定义，18.5 实现）。
import { expect } from 'vitest';
import { accountApi } from '../../../../packages/client-core/src/index.ts';
import type { AccountEndpoint, AccountResult, TicketGrant } from '../../../../packages/client-core/src/index.ts';
import type { AuthStore, AuthToSave, SavedAuth } from '../../../src/main/auth-store.ts';
import { ConnectionManager } from '../../../src/main/connection.ts';
import type { AccountApiLike, ConnectionManagerOptions, ConnectionView } from '../../../src/main/connection.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';

/** 等状态变化的期限（重连按 FAST 退避，几百毫秒内完成；换票据、握手都在本机）。 */
export const CONNECTION_WAIT_MS = 5_000;
/** 测试里 client-core 的退避：很快重连。 */
export const FAST = { backoff: { initialMs: 20, maxMs: 100, jitter: 0 } };

/** 内存里的 AuthStore，记下每次保存和清除。 */
export interface MemoryStore extends AuthStore {
  readonly saved: AuthToSave[];
  cleared: number;
  current: SavedAuth | null;
}

export function memoryStore(initial: SavedAuth | null = null): MemoryStore {
  const s: MemoryStore = {
    saved: [],
    cleared: 0,
    current: initial,
    load: () => s.current,
    save: (a: AuthToSave) => {
      s.saved.push(a);
      s.current = { url: a.url, caPem: a.caPem, username: a.username, refreshToken: a.refreshToken, expiresAt: a.expiresAt };
      return { tokenSaved: true };
    },
    clearToken: () => {
      s.cleared++;
      if (s.current !== null) s.current = { ...s.current, refreshToken: null, expiresAt: null };
    },
  };
  return s;
}

/** 一次 POST /client/api/ticket：什么时候发的、用哪个记住登录的凭据、结果（票据原文只留在测试进程的内存里）。 */
export interface TicketCall {
  at: number;
  refreshToken: string;
  /** 还没回来时为 undefined。 */
  result?: { ok: true; ticket: string; vm: { name: string } | null } | { ok: false; status?: number; error: string };
}

/** 照常转给真的 account-api，记下每个方法的调用次数和每次换票据的情况。 */
export interface RecordingApi extends AccountApiLike {
  readonly calls: Record<'login' | 'ticket' | 'logout' | 'changePassword', number>;
  readonly tickets: TicketCall[];
}

export function recordingApi(): RecordingApi {
  const calls = { login: 0, ticket: 0, logout: 0, changePassword: 0 };
  const tickets: TicketCall[] = [];
  const ticket = async (ep: AccountEndpoint, refreshToken: string): Promise<AccountResult<TicketGrant>> => {
    calls.ticket++;
    const call: TicketCall = { at: Date.now(), refreshToken };
    tickets.push(call);
    try {
      const r = await accountApi.ticket(ep, refreshToken);
      call.result = r.ok ? { ok: true, ticket: r.ticket, vm: r.vm } : { ok: false, status: r.status, error: r.error };
      return r;
    } catch (err) {
      call.result = { ok: false, error: err instanceof Error ? err.name : 'error' };
      throw err;
    }
  };
  return {
    calls,
    tickets,
    login: (...a) => (calls.login++, accountApi.login(...a)),
    ticket,
    logout: (...a) => (calls.logout++, accountApi.logout(...a)),
    changePassword: (...a) => (calls.changePassword++, accountApi.changePassword(...a)),
  };
}

export interface ConnectionApp {
  readonly m: ConnectionManager;
  readonly store: MemoryStore;
  readonly api: RecordingApi;
  /** 每次 'change' 发出的 ConnectionView，按顺序。 */
  readonly views: ConnectionView[];
  /** start、选 be 的 CA、用 be 的子账号登录，等到主界面"已连接"。 */
  login(): Promise<void>;
  /** 最近一次的 view。 */
  last(): ConnectionView | undefined;
  close(): Promise<void>;
}

export function connectionApp(be: UiBackend, extra: Partial<ConnectionManagerOptions> = {}): ConnectionApp {
  const store = memoryStore();
  const api = recordingApi();
  const m = new ConnectionManager({ store, accountApi: api, clientOptions: FAST, ...extra });
  const views: ConnectionView[] = [];
  m.on('change', (v: ConnectionView) => views.push(v));
  const app: ConnectionApp = {
    m,
    store,
    api,
    views,
    last: () => views.at(-1),
    async login() {
      m.start();
      m.setCa(be.caPath, be.ca);
      expect(await m.login(be.url, be.username, be.password)).toEqual({ ok: true });
      await until(() => app.last()?.phase === 'main' && app.last()?.state === 'connected', '登录后进入主界面、已连接');
    },
    close: () => m.close(),
  };
  return app;
}

/** 等 cond 成立，最多 timeoutMs。 */
export async function until(cond: () => boolean, what: string, timeoutMs = CONNECTION_WAIT_MS): Promise<void> {
  await expect.poll(() => (cond() ? 'ok' : `还没有：${what}`), { timeout: timeoutMs, interval: 10 }).toBe('ok');
}

/** 管理端日志里某个事件（满足条件的）的条数。 */
export function logCount(be: UiBackend, event: string, match: (e: Record<string, unknown>) => boolean = () => true): number {
  return be.manager.logs().filter((e) => e.event === event && match(e)).length;
}
