// 登录状态和到管理端的连接（p1c design.md 决策 3；p2-manager design.md 决策 16、17）：主进程里只有一份，界面经 IPC
// 读它、听它的变化。
//
// 接口（p2-manager tasks.md 18.2）；实现见 18.5。要点：
// - 登录：地址必须以 wss:// 开头，路径为空或 / 时补成 /client；调 account-api 的 login，成功后保存地址、CA、用户名、
//   expiresAt 和加密的记住登录的凭据（密码不保存），再用取票据的函数连接（client-core 每次连接前调一次）；
// - 取票据：401 → TokenError('auth')；vm 为 null → TokenError('no_vm')；网络错误 → TokenError('network')；拿到票据时
//   记下 vm.name（主窗口标题 "DeepSea - <名字>"）；
// - token_unavailable no_vm：显示没有分配 VM 的页面（上一次关闭码是 4002 时 reclaimed 为 true），每 noVmRetryMs 自动重试；
//   token_unavailable auth：删掉保存的凭据，回登录页提示"登录已失效，请重新登录"；closed_by_manager 4001：删掉保存的凭据，
//   回登录页提示"账号已停用"；
// - 改密码：两次新密码不一致只在本地提示；成功后先保存新凭据，再提示"密码已修改"；随后的 4003 由 client-core 立即重连，
//   用新凭据换到票据。管理端先发 4003 再回响应：等响应期间（或请求期间凭据换了）换票据回 401 当作网络错误重试；
//   响应到时已经回了登录页或凭据换了，不保存；
// - 退出登录：先调 logout（失败也继续），再删掉保存的凭据，回登录页，地址、CA 和用户名预先填好；
// - 密码、凭据、票据只在主进程内存和加密后的 auth.json 里，交给 addSecret 登记进日志脱敏层，不进界面数据和错误信息；
//   票据过了有效期再过 60 秒由 removeSecret 移出。
//
// p3b-vm-access（design.md 决策 11，tasks.md 18.2 定义接口、18.4 实现）：
// - 安装包自带连接信息（options.bundled 为 ok）：登录、换票据、连接都用连接文件里的地址和 CA，auth-store 里保存的地址和 CA
//   不用；view().bundled 为 true，登录页只显示用户名和密码；setCa、setCaFile、clearCa 不起作用（没有改地址和 CA 的入口）；
//   保存登录信息时存的是连接文件里的地址和 CA；
// - 连接文件在但不合规（bundled 为 broken）：phase 为 'broken'，不显示登录表单，start、login 都不发起任何连接；
// - 登录页选 CA 文件（setCaFile）：读文件，只把 CERTIFICATE 块（bundled-connection.ts 的 certificateBlocks）交给 setCa，
//   一个也没有时提示 NOT_PEM_TEXT；文件里的其他内容不进内存里的状态、数据目录和错误信息；
// - 换票据时 account-api 抛 kind 为 'tls' 的 AccountApiError：照旧当作网络错误退避重试（不回登录页、不删保存的登录信息），
//   同时记下原因，连接状态文字后面加 TLS_STATE_SUFFIX；换票据成功、失败原因换成别的、连上、回登录页时清掉。
//   状态文字只在 connectionStateText 一处拼。
import { EventEmitter } from 'node:events';
import { AccountApiError, accountApi, accountApiBase, createClient, TokenError } from '../../../packages/client-core/src/index.ts';
import type { AccountEndpoint, ClientOptions, ClientStatus, DeepSeaClient } from '../../../packages/client-core/src/index.ts';
import type { AuthStore } from './auth-store.ts';
import { certificateBlocks } from './bundled-connection.ts';
import type { BundledConnection, BundledState } from './bundled-connection.ts';
import { readFileSync, statSync } from 'node:fs';
import { CONNECTION_STATE_TEXT, isGatewayUrl, nextConnectionState, trustedCa } from './agent-remote.ts';
import type { ConnectionState } from './agent-remote.ts';

/** 界面上显示哪一页：登录页、主界面、没有分配 VM 的页面、安装包里的连接信息损坏的页面。 */
export type ConnectionPhase = 'login' | 'main' | 'no_vm' | 'broken';

/** 交给界面的登录状态（不含密码、凭据、票据）。 */
export interface ConnectionView {
  phase: ConnectionPhase;
  /** 登录页预先填好的地址。 */
  url: string;
  /** 登录页预先填好的用户名。 */
  username: string;
  /** 登录页显示的 CA：选中的文件路径，或"已保存的 CA 证书"；没有 CA 时为 null。 */
  caLabel: string | null;
  /** 登录页的错误提示。 */
  error: string | null;
  /** 没有分配 VM 的页面：这次是因为 VM 被收回（4002）。 */
  reclaimed: boolean;
  state: ConnectionState;
  stateText: string;
  /** 连上的 VM 的显示名（最近一次换票据拿到的）；没有时为 null。 */
  vmName: string | null;
  /** 用的是安装包自带的连接信息：登录页不显示网关地址和 CA 证书两项。 */
  bundled: boolean;
}

export const SAVED_CA_LABEL = '已保存的 CA 证书';

/** 连接文件在但不合规时整页显示的提示（规格 desktop-client「安装包自带连接信息」）。 */
export const BROKEN_BUNDLE_TEXT = '安装包里的连接信息损坏，请向管理员重新要一份安装包';

/** 换票据因为证书校验失败没成功时，连接状态文字后面加的说明。 */
export const TLS_STATE_SUFFIX = '（证书校验失败）';

/** 选的 CA 文件里没有 CERTIFICATE 块。 */
export const NOT_PEM_TEXT = '这不是 PEM 格式的证书';

/** 登录页选 CA 文件的大小上限。 */
export const MAX_CA_BYTES = 1024 * 1024;

/** 连接状态文字：CONNECTION_STATE_TEXT[state]，tlsFailed 时后面加 TLS_STATE_SUFFIX。界面上的状态文字只在这里拼。 */
export function connectionStateText(state: ConnectionState, tlsFailed: boolean): string {
  return tlsFailed ? `${CONNECTION_STATE_TEXT[state]}${TLS_STATE_SUFFIX}` : CONNECTION_STATE_TEXT[state];
}

/** 没有分配 VM 时自动重试的间隔。 */
export const NO_VM_RETRY_MS = 60_000;

/** 子账号 API（client-core 的 account-api），测试可以注入。 */
export type AccountApiLike = Pick<typeof accountApi, 'login' | 'ticket' | 'logout' | 'changePassword'>;

export interface ConnectionManagerOptions {
  store: AuthStore;
  /** 测试注入，默认 client-core 的 account-api。 */
  accountApi?: AccountApiLike;
  /** 测试注入，默认 client-core 的 createClient。 */
  createClient?: (options: ClientOptions) => DeepSeaClient;
  /** 传给 createClient 的其余选项（测试里调快重连）。 */
  clientOptions?: Partial<Omit<ClientOptions, 'url' | 'token' | 'ca'>>;
  /** 没有分配 VM 时自动重试的间隔，默认 NO_VM_RETRY_MS。 */
  noVmRetryMs?: number;
  /** 把密码、凭据、票据登记给日志脱敏层。 */
  addSecret?: (secret: string) => void;
  /** 票据过期（有效期加 ticketSecretGraceMs）后把它移出日志脱敏层的精确替换集合。 */
  removeSecret?: (secret: string) => void;
  /** 票据过期后再等多久才移出，默认 TICKET_SECRET_GRACE_MS（测试里调短）。 */
  ticketSecretGraceMs?: number;
  /** 登录时报给管理端的版本号（审计里的 clientVersion）。 */
  clientVersion?: string;
  /** 安装包自带的连接信息（bundled-connection.ts 的 loadBundledConnection），默认 { kind: 'none' }。 */
  bundled?: BundledState;
}

/** 票据过了有效期再过这么久，才从脱敏层的精确替换集合里移除（第 1 轮审查 D5）。 */
export const TICKET_SECRET_GRACE_MS = 60_000;

export type ActionResult = { ok: true } | { ok: false; error: string };

/** 退出登录时请管理端作废凭据的期限：管理端不在时不让界面等满 account-api 默认的 30 秒。 */
const LOGOUT_TIMEOUT_MS = 5_000;

const RELOGIN_TEXT = '登录已失效，请重新登录';
const DISABLED_TEXT = '账号已停用';
const BUSY_TEXT = '管理端忙，请稍后再试';
/** 按来源地址被限制（p3b-vm-access 决策 8）：登录和改密码回 429 时。 */
const RATE_LIMITED_TEXT = '尝试太频繁，请稍后再试';
/** 子账号密码的最大长度（sub-accounts 规格：8 到 128 个字符）。 */
const MAX_PASSWORD_LENGTH = 128;

/** 'change' 事件：参数是新的 ConnectionView。'client' 事件：参数是当前的客户端（退出登录、断开后为 null）。 */
export class ConnectionManager extends EventEmitter {
  private readonly store: AuthStore;
  private readonly api: AccountApiLike;
  private readonly create: (options: ClientOptions) => DeepSeaClient;
  private readonly clientOptions: Partial<Omit<ClientOptions, 'url' | 'token' | 'ca'>>;
  private readonly noVmRetryMs: number;
  private readonly addSecret: (secret: string) => void;
  private readonly removeSecret: (secret: string) => void;
  private readonly ticketSecretGraceMs: number;
  private readonly clientVersion: string | undefined;
  /** 安装包自带的连接信息；没有（或损坏）时为 null。 */
  private readonly bundled: BundledConnection | null;
  /** 最近一次换票据是因为证书校验失败没成功：连接状态文字后面加 TLS_STATE_SUFFIX。 */
  private ticketTls = false;
  private phase: ConnectionPhase = 'login';
  private url = '';
  private username = '';
  private caPem: string | null = null;
  private caLabel: string | null = null;
  private error: string | null = null;
  private state: ConnectionState = 'closed';
  private vmName: string | null = null;
  /** 记住登录的凭据（只在内存里，保存时由 auth-store 加密）。 */
  private refreshToken: string | null = null;
  /** 上一次被管理端以 4002 断开，还没再连上：没有 VM 的页面标明"VM 已被收回"。 */
  private reclaimed = false;
  /** 最近一次换票据回的是 403 disabled：token_unavailable auth 时提示"账号已停用"。 */
  private ticketDisabled = false;
  /** 连续几次握手回 401（连上一次就清零）。 */
  private authFailures = 0;
  private current: DeepSeaClient | null = null;
  private offStatus: (() => void) | null = null;
  private noVmTimer: NodeJS.Timeout | null = null;
  private busy = false;
  /** 正在等管理端回应的改密码请求数。 */
  private changingPassword = 0;

  constructor(options: ConnectionManagerOptions) {
    super();
    this.store = options.store;
    this.api = options.accountApi ?? accountApi;
    this.create = options.createClient ?? createClient;
    this.clientOptions = options.clientOptions ?? {};
    this.noVmRetryMs = options.noVmRetryMs ?? NO_VM_RETRY_MS;
    this.addSecret = options.addSecret ?? (() => {});
    this.removeSecret = options.removeSecret ?? (() => {});
    this.ticketSecretGraceMs = options.ticketSecretGraceMs ?? TICKET_SECRET_GRACE_MS;
    this.clientVersion = options.clientVersion;
    const bundled = options.bundled ?? { kind: 'none' };
    this.bundled = bundled.kind === 'ok' ? bundled.connection : null;
    if (this.bundled !== null) {
      this.url = this.bundled.url;
      this.caPem = this.bundled.caPem;
    }
    if (bundled.kind === 'broken') {
      this.phase = 'broken';
      this.error = BROKEN_BUNDLE_TEXT;
    }
  }

  /** 安装包自带连接信息，或者连接文件损坏：地址和 CA 都不能改。 */
  private get fixedGateway(): boolean {
    return this.bundled !== null || this.phase === 'broken';
  }

  /** 换票据时的失败原因是不是证书校验失败；变了就通知界面。 */
  private setTicketTls(failed: boolean): void {
    if (this.ticketTls === failed) return;
    this.ticketTls = failed;
    this.changed();
  }

  get client(): DeepSeaClient | null {
    return this.current;
  }

  view(): ConnectionView {
    return {
      phase: this.phase,
      url: this.url,
      username: this.username,
      caLabel: this.caLabel,
      error: this.error,
      reclaimed: this.phase === 'no_vm' && this.reclaimed,
      state: this.state,
      stateText: connectionStateText(this.state, this.ticketTls),
      vmName: this.vmName,
      bundled: this.bundled !== null,
    };
  }

  /** 读保存的登录信息；有凭据就自动连接。 */
  start(): void {
    // 连接文件损坏：不读保存的登录信息，不连接
    if (this.phase === 'broken') {
      this.changed();
      return;
    }
    const saved = this.store.load();
    if (saved === null) {
      this.changed();
      return;
    }
    this.username = saved.username;
    // 带连接文件时保存的地址和 CA 不用（构造时已经换成连接文件里的）
    if (this.bundled === null) {
      this.url = saved.url;
      this.caPem = saved.caPem;
      this.caLabel = saved.caPem === null ? null : SAVED_CA_LABEL;
    }
    if (saved.refreshToken === null) {
      this.changed();
      return;
    }
    this.addSecret(saved.refreshToken);
    // 保存的地址照登录时的规则校验（第 1 轮审查 D6）：不合格就回登录页重新填，不拿它去无限重连
    const gateway = normalizeGatewayUrl(this.url);
    if (gateway === null) {
      this.error = loginFailureText({ kind: 'bad_url' });
      this.changed();
      return;
    }
    this.url = gateway;
    this.refreshToken = saved.refreshToken;
    if (!this.connect()) {
      // 保存的地址或 CA 不合格：回登录页重新填
      this.refreshToken = null;
      this.changed();
      return;
    }
    this.phase = 'main';
    this.state = 'connecting';
    this.changed();
  }

  /** 登录页选中了 CA 文件。 */
  setCa(path: string, pem: string): void {
    if (this.fixedGateway) return;
    this.caPem = pem;
    this.caLabel = path;
    this.changed();
  }

  /**
   * 登录页选中了 CA 文件 file：读它（超过 MAX_CA_BYTES 提示"证书文件太大"，读不了提示"读不了这个文件"），只把其中的
   * CERTIFICATE 块交给 setCa；一个也没有时提示 NOT_PEM_TEXT，已选的 CA 不变。带连接文件时什么也不做，返回失败。
   */
  setCaFile(file: string): { ok: true } | { ok: false; message: string } {
    if (this.fixedGateway) return { ok: false, message: '安装包自带 CA 证书，不能更换' };
    let blocks: string[];
    try {
      if (statSync(file).size > MAX_CA_BYTES) return { ok: false, message: '证书文件太大' };
      // 原文只在这里：取出证书块后丢掉，私钥等其他内容不进状态、数据目录和错误信息
      blocks = certificateBlocks(readFileSync(file, 'utf8'));
    } catch {
      return { ok: false, message: '读不了这个文件' };
    }
    if (blocks.length === 0) return { ok: false, message: NOT_PEM_TEXT };
    this.setCa(file, `${blocks.join('\n')}\n`);
    return { ok: true };
  }

  clearCa(): void {
    if (this.fixedGateway) return;
    this.caPem = null;
    this.caLabel = null;
    this.changed();
  }

  /** 用子账号的用户名和密码登录。失败时 error 是给登录页的中文提示。 */
  async login(url: string, username: string, password: string): Promise<ActionResult> {
    // 只在登录页上登录（连接文件损坏时 phase 是 broken，同样不发起任何连接）
    if (this.phase !== 'login' || this.busy) return { ok: false, error: '正在登录' };
    this.busy = true;
    try {
      // 带连接文件时地址参数不用
      const loginUrl = this.bundled === null ? url : this.bundled.url;
      this.url = loginUrl;
      this.username = username;
      this.addSecret(password);
      const gateway = normalizeGatewayUrl(loginUrl);
      if (gateway === null) return this.loginFailed(loginFailureText({ kind: 'bad_url' }));
      this.url = gateway;
      let r: Awaited<ReturnType<AccountApiLike['login']>>;
      try {
        r = await this.api.login(this.endpoint(gateway), {
          username,
          password,
          ...(this.clientVersion === undefined ? {} : { clientVersion: this.clientVersion }),
        });
      } catch (err) {
        return this.loginFailed(loginFailureText({ kind: apiErrorKind(err) }));
      }
      if (!r.ok) return this.loginFailed(loginFailureText(r));
      this.addSecret(r.refreshToken);
      try {
        this.store.save({ url: gateway, caPem: this.caPem, username, refreshToken: r.refreshToken, expiresAt: r.expiresAt });
      } catch (err) {
        // 存不下（磁盘满、没有权限）：不连接，留在登录页（凭据只在这次调用的内存里，随后丢掉）
        return this.loginFailed(`登录信息保存失败${errCode(err)}，请检查数据目录`);
      }
      this.refreshToken = r.refreshToken;
      this.ticketDisabled = false;
      this.reclaimed = false;
      this.authFailures = 0;
      if (!this.connect()) {
        this.refreshToken = null;
        return this.loginFailed(loginFailureText({ kind: 'tls' }));
      }
      this.phase = 'main';
      this.error = null;
      this.state = 'connecting';
      this.changed();
      return { ok: true };
    } finally {
      this.busy = false;
    }
  }

  /** 改密码。confirm 和 newPassword 不一致时只在本地提示，不发请求。 */
  async changePassword(oldPassword: string, newPassword: string, confirm: string): Promise<ActionResult> {
    if (newPassword !== confirm) return { ok: false, error: '两次输入的新密码不一样' };
    // 子账号密码最长 128 位（sub-accounts 规格）：更长的直接拒绝，不截断（第 1 轮审查 D4）
    if (newPassword.length > MAX_PASSWORD_LENGTH) return { ok: false, error: `新密码最多 ${MAX_PASSWORD_LENGTH} 位` };
    const refresh = this.refreshToken;
    if (refresh === null || this.phase === 'login') return { ok: false, error: RELOGIN_TEXT };
    this.addSecret(oldPassword);
    this.addSecret(newPassword);
    let r: Awaited<ReturnType<AccountApiLike['changePassword']>>;
    // 管理端先以 4003 断开再回响应（决策 6）：等响应期间换票据回的 401 当作暂时连不上（见 fetchTicket）
    this.changingPassword++;
    try {
      r = await this.api.changePassword(this.endpoint(this.url), refresh, { oldPassword, newPassword });
    } catch (err) {
      return { ok: false, error: apiErrorKind(err) === 'tls' ? '证书校验失败' : '连不上管理端' };
    } finally {
      this.changingPassword--;
    }
    if (r.ok && this.refreshToken !== refresh) {
      // 等响应期间已经退出登录、回了登录页（两者都把 refreshToken 清成 null）或换了凭据：不保存这次的新凭据（第 1 轮审查 D1）
      this.addSecret(r.refreshToken);
      return { ok: false, error: '密码已修改，请用新密码重新登录' };
    }
    if (!r.ok) {
      if (r.status === 403) return { ok: false, error: '原密码不对' };
      if (r.status === 400 && r.error === 'weak_password') return { ok: false, error: '新密码至少 8 位' };
      if (r.status === 401) return { ok: false, error: RELOGIN_TEXT };
      // 锁定、scrypt 排队满：和登录页同样的提示（第 1 轮审查 D4）
      if (r.status === 423) return { ok: false, error: loginFailureText(r) };
      if (r.status === 503) return { ok: false, error: BUSY_TEXT };
      if (r.status === 429) return { ok: false, error: RATE_LIMITED_TEXT };
      return { ok: false, error: '密码修改失败' };
    }
    this.addSecret(r.refreshToken);
    // 先保存新凭据，随后的 4003 由 client-core 立即重连，取票据的函数用的就是它
    this.refreshToken = r.refreshToken;
    try {
      this.store.save({ url: this.url, caPem: this.caPem, username: this.username, refreshToken: r.refreshToken, expiresAt: r.expiresAt });
    } catch (err) {
      return { ok: false, error: `密码已修改，但登录信息保存失败${errCode(err)}，下次启动需要重新登录` };
    }
    return { ok: true };
  }

  /** 没有分配 VM 的页面上点"重试"：立即再换一次票据。 */
  async retry(): Promise<void> {
    if (this.phase !== 'no_vm' || this.refreshToken === null) return;
    this.clearNoVmTimer();
    await this.detach();
    if (!this.connect()) this.toLogin(RELOGIN_TEXT, true);
  }

  /** 退出登录：请管理端作废凭据（失败也继续），删掉保存的凭据，回登录页。 */
  async logout(): Promise<void> {
    const refresh = this.refreshToken;
    this.refreshToken = null;
    this.clearNoVmTimer();
    await this.detach();
    if (refresh !== null) {
      try {
        await this.api.logout(this.endpoint(this.url, LOGOUT_TIMEOUT_MS), refresh);
      } catch {
        // 管理端不在、网络不通：照样删掉本地的凭据
      }
    }
    this.phase = 'login';
    this.error = this.clearSavedToken();
    this.state = 'closed';
    this.vmName = null;
    this.reclaimed = false;
    this.ticketTls = false;
    this.changed();
  }

  /** 应用退出时关掉连接，不动保存的登录信息。 */
  async close(): Promise<void> {
    this.clearNoVmTimer();
    await this.detach();
  }

  private endpoint(gatewayUrl: string, timeoutMs?: number): AccountEndpoint {
    return { base: accountApiBase(gatewayUrl), ca: trustedCa(this.caPem), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
  }

  private loginFailed(error: string): ActionResult {
    this.error = error;
    this.changed();
    return { ok: false, error };
  }

  /** 每次连接前换一张票据（决策 16、17）；凭据只在请求里，错误信息里不带。 */
  private async fetchTicket(): Promise<string> {
    const refresh = this.refreshToken;
    if (refresh === null) throw new TokenError('auth');
    let r: Awaited<ReturnType<AccountApiLike['ticket']>>;
    try {
      r = await this.api.ticket(this.endpoint(this.url), refresh);
    } catch (err) {
      // 照旧当作暂时连不上退避重试；证书校验失败时记下原因，给连接状态文字加说明
      this.setTicketTls(err instanceof AccountApiError && err.kind === 'tls');
      throw new TokenError('network');
    }
    this.setTicketTls(false);
    if (!r.ok) {
      if (r.status === 401) {
        // 改密码作废了旧凭据、新凭据还没到手（或请求期间刚换了凭据）：不算登录失效，退避后用新凭据再换（第 1 轮审查 D1）
        if (this.changingPassword > 0 || (this.refreshToken !== null && this.refreshToken !== refresh)) throw new TokenError('network');
        throw new TokenError('auth');
      }
      if (r.status === 403) {
        this.ticketDisabled = r.error === 'disabled';
        throw new TokenError('auth');
      }
      // 管理端内部错误等：当作暂时连不上，照常退避
      throw new TokenError('network');
    }
    this.addSecret(r.ticket);
    this.forgetTicketLater(r.ticket, r.expiresInMs);
    if (r.vm === null) throw new TokenError('no_vm');
    if (this.vmName !== r.vm.name) {
      this.vmName = r.vm.name;
      this.changed();
    }
    return r.ticket;
  }

  /**
   * 票据过了有效期再过宽限时间，移出脱敏层的精确替换集合（第 1 轮审查 D5）；`deepsea_tk_` 仍有格式规则兜底。
   * 有效期不是有限的非负数时按 0 算（只等宽限时间）；计时器 unref，不拖住应用退出。
   */
  private forgetTicketLater(ticket: string, expiresInMs: number): void {
    const ms = (Number.isFinite(expiresInMs) && expiresInMs > 0 ? expiresInMs : 0) + this.ticketSecretGraceMs;
    // setTimeout 超过 2^31-1 毫秒会立即触发：封顶
    setTimeout(() => this.removeSecret(ticket), Math.min(ms, 2 ** 31 - 1)).unref();
  }

  /** 用保存的凭据建客户端（client-core 立即开始连接）。地址或 CA 不合格时返回 false。 */
  private connect(): boolean {
    let client: DeepSeaClient;
    try {
      client = this.create({ ...this.clientOptions, url: this.url, token: () => this.fetchTicket(), ca: trustedCa(this.caPem) });
    } catch {
      return false;
    }
    this.current = client;
    this.offStatus = client.onStatus((st) => {
      if (this.current === client) this.onStatus(st);
    });
    this.emit('client', client);
    return true;
  }

  private onStatus(st: ClientStatus): void {
    switch (st.type) {
      case 'connected':
        this.phase = 'main';
        this.error = null;
        this.reclaimed = false;
        this.authFailures = 0;
        this.ticketTls = false;
        this.clearNoVmTimer();
        break;
      case 'closed_by_manager':
        if (st.code === 4001) {
          this.toLogin(DISABLED_TEXT, true);
          return;
        }
        if (st.code === 4002) this.reclaimed = true;
        break;
      case 'token_unavailable':
        if (st.reason === 'auth') {
          this.toLogin(this.ticketDisabled ? DISABLED_TEXT : RELOGIN_TEXT, true);
          return;
        }
        this.toNoVm();
        return;
      case 'auth_failed':
        // 握手回 401（票据刚换到就过期、账号刚好被停用……）：换一张新票据再试一次；连着两次才当登录失效
        this.authFailures++;
        if (this.authFailures > 1) {
          this.toLogin(RELOGIN_TEXT, true);
          return;
        }
        void this.detach().then(() => {
          if (this.refreshToken !== null && this.current === null && !this.connect()) this.toLogin(RELOGIN_TEXT, true);
        });
        return;
      default:
        break;
    }
    const next = nextConnectionState(this.state === 'closed' ? 'connecting' : this.state, st);
    if (next !== this.state || st.type === 'connected') {
      this.state = next;
      this.changed();
    }
  }

  private toNoVm(): void {
    void this.detach();
    this.phase = 'no_vm';
    this.state = 'closed';
    this.vmName = null;
    this.clearNoVmTimer();
    this.noVmTimer = setTimeout(() => {
      this.noVmTimer = null;
      void this.retry();
    }, this.noVmRetryMs);
    this.changed();
  }

  /** 回登录页；clear 时删掉保存的凭据（地址、CA、用户名留着）。 */
  private toLogin(error: string, clear: boolean): void {
    this.refreshToken = null;
    this.clearNoVmTimer();
    void this.detach();
    const clearFailed = clear ? this.clearSavedToken() : null;
    this.phase = 'login';
    this.error = clearFailed === null ? error : `${error}；${clearFailed}`;
    this.state = 'closed';
    this.vmName = null;
    this.reclaimed = false;
    this.ticketTls = false;
    this.changed();
  }

  /**
   * 删掉保存的凭据。删不掉（没有权限、文件被占用）时不抛出，照样回登录页（第 1 轮审查 D9），返回给登录页的提示；
   * 删掉了返回 null。
   */
  private clearSavedToken(): string | null {
    try {
      this.store.clearToken();
      return null;
    } catch (err) {
      return `本地登录信息没能删掉${errCode(err)}`;
    }
  }

  private clearNoVmTimer(): void {
    if (this.noVmTimer !== null) clearTimeout(this.noVmTimer);
    this.noVmTimer = null;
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

/** 地址必须以 wss:// 开头；路径为空或 / 时补成 /client。不合格时返回 null。 */
function normalizeGatewayUrl(url: string): string | null {
  if (!isGatewayUrl(url)) return null;
  const u = new URL(url);
  if (u.pathname === '' || u.pathname === '/') u.pathname = '/client';
  if (u.pathname !== '/client' || u.search !== '' || u.hash !== '') return null;
  return u.href;
}

/** account-api 抛的错误 → 种类；CA 不是 PEM 证书这类本地错误当作证书问题。 */
function apiErrorKind(err: unknown): 'tls' | 'network' | 'bad_response' {
  if (err instanceof AccountApiError) return err.kind;
  return 'tls';
}

function errCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? `（${code}）` : '';
}

/** 登录失败 → 登录页的提示（决策 17）。retryAfterSec 向上取整到分钟。 */
export function loginFailureText(failure: { status: number; error: string; retryAfterSec?: number } | { kind: 'tls' | 'network' | 'bad_response' | 'bad_url' }): string {
  if ('kind' in failure) {
    if (failure.kind === 'tls') return '证书校验失败';
    if (failure.kind === 'network') return '连不上管理端';
    if (failure.kind === 'bad_url') return '地址必须以 wss:// 开头';
    return '登录失败';
  }
  if (failure.status === 401) return '用户名或密码不对';
  if (failure.status === 423) {
    const sec = failure.retryAfterSec;
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '尝试次数过多，请稍后再试';
    return `尝试次数过多，请 ${Math.ceil(sec / 60)} 分钟后再试`;
  }
  if (failure.status === 403 && failure.error === 'disabled') return DISABLED_TEXT;
  // 按来源地址被限制、scrypt 排队满（p3b-vm-access 决策 8，P2 审查 D4）
  if (failure.status === 429) return RATE_LIMITED_TEXT;
  if (failure.status === 503) return BUSY_TEXT;
  return '登录失败';
}
