// 登录状态和到网关的连接（p1c design.md 决策 3）：主进程里只有一份，界面经 IPC 读它、听它的变化。
//
// - 启动时有保存的 token 就自动连接，先进主界面、状态"正在连接"；被拒绝（auth_failed）时删掉保存的 token，
//   回到登录页并提示"token 不对"；网络不通、证书不对时留在主界面，状态"连接断开，正在重连"，client-core 照常重连；
// - 登录页：地址必须以 wss:// 开头；CA 可选（选文件后在内存里记下 PEM）；登录成功才保存，失败时什么也不写；
// - 退出登录：关掉连接，删掉保存的 token，回到登录页；
// - token 只在内存里和加密后的 auth.json 里，不进界面数据、日志和错误信息。
import { EventEmitter } from 'node:events';
import { createClient } from '../../../packages/client-core/src/index.ts';
import type { ClientOptions, MoorClient } from '../../../packages/client-core/src/index.ts';
import type { AuthStore } from './auth-store.ts';
import { CONNECTION_STATE_TEXT, LOGIN_FAILURE_TEXT, nextConnectionState, openGateway, trustedCa } from './agent-remote.ts';
import type { ConnectionState, GatewayLogin, OpenGatewayResult } from './agent-remote.ts';

/** 交给界面的登录状态（不含 token）。 */
export interface ConnectionView {
  phase: 'login' | 'main';
  /** 登录页预先填好的地址。 */
  url: string;
  /** 登录页显示的 CA：选中的文件路径，或"已保存的 CA 证书"；没有 CA 时为 null。 */
  caLabel: string | null;
  /** 登录页的错误提示。 */
  error: string | null;
  state: ConnectionState;
  stateText: string;
}

export const SAVED_CA_LABEL = '已保存的 CA 证书';

export interface ConnectionManagerOptions {
  store: AuthStore;
  /** 测试注入。 */
  openGateway?: (login: GatewayLogin) => Promise<OpenGatewayResult>;
  createClient?: (options: ClientOptions) => MoorClient;
}

/** 'change' 事件：参数是新的 ConnectionView。'client' 事件：参数是当前的客户端（退出登录后为 null）。 */
export class ConnectionManager extends EventEmitter {
  private readonly store: AuthStore;
  private readonly open: (login: GatewayLogin) => Promise<OpenGatewayResult>;
  private readonly create: (options: ClientOptions) => MoorClient;
  private phase: 'login' | 'main' = 'login';
  private url = '';
  private caPem: string | null = null;
  private caLabel: string | null = null;
  private error: string | null = null;
  private state: ConnectionState = 'closed';
  private current: MoorClient | null = null;
  private offStatus: (() => void) | null = null;
  private loggingIn = false;

  constructor(options: ConnectionManagerOptions) {
    super();
    this.store = options.store;
    this.open = options.openGateway ?? ((login) => openGateway(login));
    this.create = options.createClient ?? createClient;
  }

  get client(): MoorClient | null {
    return this.current;
  }

  view(): ConnectionView {
    return { phase: this.phase, url: this.url, caLabel: this.caLabel, error: this.error, state: this.state, stateText: CONNECTION_STATE_TEXT[this.state] };
  }

  /** 读保存的登录信息；有 token 就自动连接。 */
  start(): void {
    const saved = this.store.load();
    if (saved === null) {
      this.changed();
      return;
    }
    this.url = saved.url;
    this.caPem = saved.caPem;
    this.caLabel = saved.caPem === null ? null : SAVED_CA_LABEL;
    if (saved.token === null) {
      this.changed();
      return;
    }
    let client: MoorClient;
    try {
      client = this.create({ url: saved.url, token: saved.token, ca: trustedCa(saved.caPem) });
    } catch {
      // 保存的地址或 CA 不合格：回登录页重新填
      this.changed();
      return;
    }
    this.phase = 'main';
    this.state = 'connecting';
    this.attach(client);
    this.changed();
  }

  /** 登录页选中了 CA 文件。 */
  setCa(path: string, pem: string): void {
    this.caPem = pem;
    this.caLabel = path;
    this.changed();
  }

  clearCa(): void {
    this.caPem = null;
    this.caLabel = null;
    this.changed();
  }

  async login(url: string, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.phase !== 'login' || this.loggingIn) return { ok: false, error: '正在登录' };
    this.loggingIn = true;
    try {
      this.url = url;
      const r = await this.open({ url, token, caPem: this.caPem });
      if (!r.ok) {
        this.error = LOGIN_FAILURE_TEXT[r.failure];
        this.changed();
        return { ok: false, error: this.error };
      }
      try {
        this.store.save({ url, caPem: this.caPem, token });
      } catch (err) {
        // 存不下（磁盘满、没有权限）：已经连上的客户端要关掉，不然它带着 token 一直连着、重连，界面却还在登录页
        await r.client.close().catch(() => {});
        const code = (err as { code?: unknown }).code;
        this.error = `登录信息保存失败${typeof code === 'string' ? `（${code}）` : ''}，请检查数据目录`;
        this.changed();
        return { ok: false, error: this.error };
      }
      this.phase = 'main';
      this.error = null;
      this.state = 'connected';
      this.attach(r.client);
      this.changed();
      return { ok: true };
    } finally {
      this.loggingIn = false;
    }
  }

  async logout(): Promise<void> {
    this.store.clearToken();
    await this.detach();
    this.phase = 'login';
    this.error = null;
    this.state = 'closed';
    this.changed();
  }

  /** 应用退出时关掉连接，不动保存的登录信息。 */
  async close(): Promise<void> {
    await this.detach();
  }

  private attach(client: MoorClient): void {
    this.current = client;
    this.offStatus = client.onStatus((st) => {
      if (this.current !== client) return;
      if (st.type === 'auth_failed') {
        // 保存的 token 被拒绝：删掉，回登录页
        this.store.clearToken();
        void this.detach();
        this.phase = 'login';
        this.error = LOGIN_FAILURE_TEXT.auth_failed;
        this.state = 'closed';
        this.changed();
        return;
      }
      const next = nextConnectionState(this.state, st);
      if (next !== this.state) {
        this.state = next;
        this.changed();
      }
    });
    if (client.connected && this.state === 'connecting') this.state = 'connected';
    this.emit('client', client);
  }

  private async detach(): Promise<void> {
    const client = this.current;
    this.current = null;
    this.offStatus?.();
    this.offStatus = null;
    if (client !== null) {
      this.emit('client', null);
      await client.close();
    }
  }

  private changed(): void {
    this.emit('change', this.view());
  }
}
