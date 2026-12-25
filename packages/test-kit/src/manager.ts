// 测试管理端（p2-manager design.md 决策 18「测试管理端」）。
//
// startTestManager：在 deepsea-test-* 临时目录里 init（跳过 icacls），三个入口都监听 127.0.0.1:0，中转端入口证书的
// 其他主机名里加 localhost（端到端测试的反向隧道连的是 localhost）；进程内调 startManager，可以注入假的建 VM 接口
// 和假时钟。日志收在内存里。
//
// 管理员默认是 TEST_ADMIN_USERNAME / TEST_ADMIN_PASSWORD（测试用的假密码）。
// 后台登录、建子账号、建 VM、markReady、分配、取票据这些辅助函数，在实现对应 API 的组里加上（第 5–8 组）。
import { rmSync } from 'node:fs';
import http from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { startManager } from '../../../manager/src/app.ts';
import type { AgentUpgradePackage, ManagerApp, ManagerHyperVOptions, StartManagerOptions } from '../../../manager/src/app.ts';
import type { Clock } from '../../../manager/src/clock.ts';
import { initDataDir } from '../../../manager/src/data-dir.ts';
import { createLogger } from '../../../manager/src/log.ts';
import { login as accountLogin, ticket as accountTicket } from '../../client-core/src/account-api.ts';
import type { AgentTarget } from './agent.ts';
import { createFakeProvider } from './fake-provider.ts';
import type { FakeProvider } from './fake-provider.ts';
import { EMPTY_HEALTH, openTestConnection } from './gateway.ts';
import type { ConnectOptions, ConnectResult, RecordedRpc, TestConnection } from './gateway.ts';
import { makeTempDir } from './temp.ts';
import type { Settings } from '../../../manager/src/settings.ts';
import type { Store } from '../../../manager/src/store/index.ts';
import type { VmProvider } from '../../../manager/src/vm/provider.ts';

export const TEST_ADMIN_USERNAME = 'admin';
export const TEST_ADMIN_PASSWORD = 'deepsea-test-admin-pass';

export interface TestManagerOptions {
  /** 建 VM 的接口，默认 createFakeProvider()；要测"没有建 VM 的能力"时传 UnavailableProvider。 */
  provider?: VmProvider;
  clock?: Clock;
  /** 覆盖设置的初始值（三个入口的 host 和 port 默认是 127.0.0.1 和 0）。 */
  settings?: Partial<Settings>;
  admin?: { username: string; password: string };
  /**
   * RPC 记录器（同 startTestGateway 的 recordRpcs，p1c design.md 决策 14）：为 true 时 rpcs 按转发顺序记下管理端转发给
   * 中转端的每个使用端请求（agentId 是 vmId，参数是深拷贝）；管理端自己以 cid mgr 发的请求不记。
   */
  recordRpcs?: boolean;
  /**
   * 假的 Hyper-V（p3b-vm-access design.md 决策 16）：runner 用 createFakeHyperV().runner，build.stageRunner 是可控的镜像构建，
   * networkInterfaces 是注入的网卡列表。原样交给 startManager。
   */
  hyperv?: ManagerHyperVOptions;
  /** 中转端入口来源限制的注入（网卡列表、连接的来源地址），原样交给 startManager。 */
  agentEntrySource?: StartManagerOptions['agentEntrySource'];
  /** 公网入口的注入（frpc.exe 所在目录、读状态的间隔），原样交给 startManager。 */
  publicEntry?: StartManagerOptions['publicEntry'];
  /** scrypt 两个限流器的参数（测试用 hold 占住名额），原样交给 startManager。 */
  scryptGates?: StartManagerOptions['scryptGates'];
  /** 假的中转端升级包和版本（决策 9），原样交给 startManager。 */
  upgradePackage?: () => Promise<AgentUpgradePackage | null>;
  /** 备份的注入（建硬链接、icacls、每一步开始前的钩子），原样交给 startManager；skipAcl 默认 true（测试只用临时目录）。 */
  backup?: StartManagerOptions['backup'];
  /** 使用端安装包的注入（假的构建脚本、Electron 的目录），原样交给 startManager。 */
  clientPackage?: StartManagerOptions['clientPackage'];
}

/** 后台的一次 HTTP 响应。body 是解析后的 JSON（不是 JSON 时为 undefined），text 是原文。 */
export interface AdminHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: any;
  text: string;
}

export interface AdminRequestOptions {
  /** JSON 请求体。 */
  body?: unknown;
  /** Cookie 头，默认不带。 */
  cookie?: string;
  /** Origin 头：默认 `http://127.0.0.1:<后台端口>`；null 表示不带。 */
  origin?: string | null;
  /** 是否带 `X-DeepSea-Admin: 1`，默认 true。 */
  adminHeader?: boolean;
  /** Host 头，默认 `127.0.0.1:<后台端口>`；null 表示不带。 */
  host?: string | null;
  headers?: Record<string, string>;
}

/** 已登录的后台会话：请求自动带 cookie、Origin 和 X-DeepSea-Admin。 */
export interface AdminClient {
  /** `deepsea_admin=<凭据>` */
  readonly cookie: string;
  request(method: string, path: string, opts?: Omit<AdminRequestOptions, 'cookie'>): Promise<AdminHttpResponse>;
  get(path: string): Promise<AdminHttpResponse>;
  post(path: string, body?: unknown): Promise<AdminHttpResponse>;
  put(path: string, body?: unknown): Promise<AdminHttpResponse>;
  delete(path: string, body?: unknown): Promise<AdminHttpResponse>;
}

export interface TestManager {
  /** 向后台发一个请求（path 以 / 开头），不自动登录。 */
  adminRequest(method: string, path: string, opts?: AdminRequestOptions): Promise<AdminHttpResponse>;
  /** 登录后台（默认用 admin 的用户名和密码），登录失败时抛错。 */
  adminSession(creds?: { username: string; password: string }): Promise<AdminClient>;
  /**
   * 经后台 API 建一个子账号，返回它的 ID；不是 201 时抛错。
   * createSubAccount、createVm、assign 共用一个 admin 的后台会话（第一次用时登录，回 401 时重新登录再发一次）。
   */
  createSubAccount(username: string, password: string): Promise<number>;
  /** 管理端实际用的建 VM 接口：默认的假接口、opts.provider，或给了 hyperv.runner 时管理端自己装的 Hyper-V 实现。 */
  readonly provider: VmProvider;
  /**
   * 经后台 API 建一台 VM（默认 2 个 CPU、4096 MiB、64 GiB），返回 vmId 和假接口截下的接入凭据。
   * 只能和默认的假接口一起用；不是 201 时抛错。
   */
  createVm(name: string, spec?: { cpuCount?: number; memoryMiB?: number; diskGiB?: number }): Promise<{ vmId: string; agentToken: string }>;
  /**
   * 测试专用：直接改数据库把 VM 置为 ready，跳过真实授权。只在进程内的句柄上有，没有 HTTP 入口。
   * 只接受 creating、awaiting_auth 且不在销毁中的 VM，做和授权成功一样的更新（state ready、loginInvalid false）；
   * 别的状态、不存在的 VM 抛错。
   */
  markReady(vmId: string): void;
  /** 经后台 API 分配，返回响应（不检查状态码）。 */
  assign(vmId: string, subAccountId: number): Promise<AdminHttpResponse>;
  /** 经 /client/api/login 登录子账号，返回记住登录的凭据；不是 200 时抛错。 */
  login(username: string, password: string): Promise<string>;
  /** 经 /client/api/ticket 换一张票据；不是 200 时抛错。 */
  ticket(refreshToken: string): Promise<string>;
  /** login 加 ticket。 */
  loginTicket(username: string, password: string): Promise<string>;
  /** 给 startTestAgent 的目标：中转端入口的端口和 CA，以这个接入凭据连接。 */
  agentTarget(agentToken: string): AgentTarget;
  /** 用任意凭据连使用端入口的 /client（undefined 时不带 Authorization 头）。stop 时断开。 */
  connectClient(token: string | undefined, options?: ConnectOptions): Promise<ConnectResult>;
  /**
   * 用任意凭据连中转端入口的 /agent。stop 时断开。
   * 管理端在中转端连上时会以 cid mgr 发 agent.setReclaim（p2-manager design.md 决策 15）；这条连接默认替测试回 {}，
   * 记进 answeredSetReclaim，不进 frames、也不交给 next，免得每个用原始连接模拟中转端的测试都先处理它。
   * 要自己读、自己回（测下发本身）的，传 answerSetReclaim: false。
   * 管理端还每 60 秒以 cid mgr 发 agent.health（决策 13）：同样默认替测试回 EMPTY_HEALTH，记进 answeredHealth；
   * 要自己回（测健康信息）的，传 answerHealth: false 或一份自己的健康信息。
   * 审计订阅（决策 10）在中转端连上时以 cid mgr 发 session.list，转发的 session.open 成功时发 session.subscribe：
   * 同样默认替测试回掉（列表为空），记进 answeredAudit；测审计订阅的传 answerAudit: false。
   * 用量（决策 14）在中转端连上 5 分钟后、之后每小时以 cid mgr 发 agent.usage：默认回 {days: []}，记进 answeredUsage；
   * 测用量的传 answerUsage: false 或一份自己的结果。
   * 自动回复前照中转端的解码校验整帧（参数等），不合格的回 BAD_REQUEST、记进 rejectedAutoRequests，stop() 时报错。
   */
  connectAgent(token: string | undefined, options?: ConnectOptions): Promise<ConnectResult>;
  /**
   * 测试专用：只从内存的分配关系里去掉这台 VM，不改数据库、不断开连接（模拟"分配关系改了、断开的通知还没执行"）。
   */
  dropOwnerInMemory(vmId: string): void;
  /**
   * 管理端以 cid mgr 向这台 VM 的中转端发请求（p2-manager design.md 决策 9，Router.requestAgent）。总是 resolve：
   * {ok:true, result} | {ok:false, error:'agent_offline'|'timeout'|'bad_result'} | {ok:false, error:'rpc', rpc}。
   * 超时按管理端的时钟（startTestManager 的 clock）计。
   */
  requestAgent: ManagerApp['requestAgent'];
  /** 数据目录（deepsea-test-* 临时目录）。 */
  readonly dir: string;
  /** 数据目录里 CA 证书的 PEM，连两个 HTTPS 入口时作为 ca 传入。 */
  readonly ca: string;
  /** wss://localhost:<端口>/agent */
  readonly agentUrl: string;
  /** wss://localhost:<端口>/client */
  readonly clientUrl: string;
  /** https://localhost:<端口>（使用端入口，子账号 API 在 /client/api/ 下） */
  readonly clientBaseUrl: string;
  /** https://localhost:<端口>/client/api/（client-core account-api 的 base） */
  readonly clientApiBase: string;
  /** http://127.0.0.1:<端口> */
  readonly adminUrl: string;
  readonly admin: { username: string; password: string };
  /** 当前的 startManager 句柄（restart 后换成新的）。 */
  readonly app: ManagerApp;
  readonly store: Store;
  /** recordRpcs 为 true 时转发给中转端的使用端请求，按转发顺序；restart 后接着记。 */
  readonly rpcs: RecordedRpc[];
  /** 管理端写出的日志行（每行一条 JSON），restart 后接着记。 */
  readonly logLines: string[];
  logs(): Array<Record<string, unknown>>;
  waitForLog(event: string, predicate?: (entry: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
  /** 关掉再用同一个数据目录起来（端口重新分配，除非设置里写了固定端口）。 */
  restart(): Promise<void>;
  /** 关掉管理端，删掉数据目录。connectAgent 开的连接自动回复时拒过不合格的请求，收尾后报错。 */
  stop(): Promise<void>;
}

/** waitForLog 的默认期限。 */
const LOG_WAIT_MS = 5000;

/** 向 127.0.0.1:<port> 发一个后台请求。Host、Origin 按 AdminRequestOptions 的默认值或给定值带上。 */
function adminHttp(port: number, method: string, urlPath: string, o: AdminRequestOptions): Promise<AdminHttpResponse> {
  const headers: Record<string, string> = {};
  const host = o.host === undefined ? `127.0.0.1:${port}` : o.host;
  if (host !== null) headers.host = host;
  const origin = o.origin === undefined ? `http://127.0.0.1:${port}` : o.origin;
  if (origin !== null) headers.origin = origin;
  if (o.adminHeader ?? true) headers['x-deepsea-admin'] = '1';
  if (o.cookie !== undefined) headers.cookie = o.cookie;
  let payload: Buffer | undefined;
  if (o.body !== undefined) {
    payload = Buffer.from(JSON.stringify(o.body), 'utf8');
    headers['content-type'] = 'application/json';
  }
  if (payload !== undefined || method === 'POST' || method === 'PUT' || method === 'PATCH') {
    headers['content-length'] = String(payload?.length ?? 0);
  }
  Object.assign(headers, o.headers);
  return new Promise((resolve, reject) => {
    // setHost: false：不让 http 模块自己补 Host，测试要能发不带 Host 的请求
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, setHost: false, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown;
        try {
          body = text === '' ? undefined : (JSON.parse(text) as unknown);
        } catch {
          body = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

export async function startTestManager(opts: TestManagerOptions = {}): Promise<TestManager> {
  const root = makeTempDir('manager');
  // makeTempDir 会在目录里写 pid 文件，数据目录用下面一层
  const dir = path.join(root, 'data');
  const admin = opts.admin ?? { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD };
  // 给了假的 Hyper-V runner 时管理端自己装 Hyper-V 的实现（p3b-vm-access 决策 2），这里不塞默认的假接口
  const injected: VmProvider | undefined = opts.provider ?? (opts.hyperv?.runner !== undefined ? undefined : createFakeProvider());
  const settings: Partial<Settings> = {
    'agentEntry.host': '127.0.0.1',
    'agentEntry.port': 0,
    'agentEntry.extraHostnames': ['localhost'],
    // 测试的连接都来自 127.0.0.1：默认不限制来源（p3b-vm-access 决策 6），测来源限制的用例自己设
    'agentEntry.allowFrom': 'any',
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
  const rpcs: RecordedRpc[] = [];
  const onForwardRequest =
    opts.recordRpcs === true
      ? (r: RecordedRpc): void => {
          rpcs.push({ agentId: r.agentId, method: r.method, params: structuredClone(r.params) });
        }
      : undefined;
  const start = (): Promise<ManagerApp> =>
    startManager({
      dataDir: dir,
      logger,
      ...(injected !== undefined ? { provider: injected } : {}),
      ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
      ...(onForwardRequest !== undefined ? { onForwardRequest } : {}),
      ...(opts.hyperv !== undefined ? { hyperv: opts.hyperv } : {}),
      ...(opts.agentEntrySource !== undefined ? { agentEntrySource: opts.agentEntrySource } : {}),
      ...(opts.publicEntry !== undefined ? { publicEntry: opts.publicEntry } : {}),
      ...(opts.scryptGates !== undefined ? { scryptGates: opts.scryptGates } : {}),
      ...(opts.clientPackage !== undefined ? { clientPackage: opts.clientPackage } : {}),
      upgradePackage: opts.upgradePackage ?? (async () => null),
      backup: { skipAcl: true, ...opts.backup },
    });

  let app = await start();
  let stopped = false;
  /** connectClient、connectAgent 开的连接，stop 时断开。 */
  const conns = new Set<TestConnection>();
  const dropConns = async (): Promise<void> => {
    for (const c of conns) c.terminate();
    await Promise.all([...conns].map((c) => c.closed));
    conns.clear();
  };
  const adminRequest = (method: string, urlPath: string, o: AdminRequestOptions = {}): Promise<AdminHttpResponse> =>
    adminHttp(app.admin.port, method, urlPath, o);
  // createSubAccount、createVm、assign 共用一个后台会话：每次登录一个 scrypt（N=2^15，负载下几百毫秒），
  // 每次重新登录时 startUiBackend 这类准备函数在 CI 上超过 5 秒的用例期限（p2-manager 19.3）。
  // 回 401 说明会话已经不在了（测试改了密码、退出、换了时钟让会话过期、重启了管理端），
  // 这时请求没有执行，重新登录后再发这一次
  let helperSession: Promise<AdminClient> | undefined;
  const helperPost = async (p: string, body: unknown): Promise<AdminHttpResponse> => {
    const cached = helperSession;
    const s = cached ?? (helperSession = tm.adminSession());
    const res = await s.then(
      (c) => c.post(p, body),
      (err: unknown) => {
        if (helperSession === s) helperSession = undefined;
        throw err;
      },
    );
    if (res.status !== 401 || cached === undefined) return res;
    if (helperSession === cached) helperSession = undefined;
    const fresh = helperSession ?? (helperSession = tm.adminSession());
    return (await fresh).post(p, body);
  };
  const tm: TestManager = {
    adminRequest,
    async createSubAccount(username, password) {
      const res = await helperPost('/admin/api/sub-accounts', { username, password });
      if (res.status !== 201) throw new Error(`create sub account failed: ${res.status} ${String(res.body?.error)}`);
      return res.body.id as number;
    },
    get provider() {
      return app.provider;
    },
    async createVm(name, spec = {}) {
      const fake = app.provider as Partial<FakeProvider>;
      if (fake.agentToken === undefined) throw new Error('createVm needs the default fake provider');
      const res = await helperPost('/admin/api/vms', { name, cpuCount: 2, memoryMiB: 4096, diskGiB: 64, ...spec });
      if (res.status !== 201) throw new Error(`create vm failed: ${res.status} ${String(res.body?.error)}`);
      const vmId = res.body.id as string;
      // 队列空闲时 create 同步开始，201 回来时假接口已经截下了凭据
      const agentToken = fake.agentToken(vmId);
      if (agentToken === undefined) throw new Error('fake provider did not see create');
      return { vmId, agentToken };
    },
    markReady(vmId) {
      // 只接受真实流程里授权成功之前的状态，做和授权成功（lifecycle.signedIn）一样的更新
      const vm = app.store.vms.get(vmId);
      if (vm === undefined) throw new Error(`markReady: no such vm ${vmId}`);
      if (vm.destroying) throw new Error(`markReady: vm ${vmId} is destroying`);
      if (vm.state !== 'creating' && vm.state !== 'awaiting_auth') throw new Error(`markReady: vm ${vmId} is ${vm.state}, expected creating or awaiting_auth`);
      app.store.vms.update(vmId, { state: 'ready', loginInvalid: false });
    },
    async assign(vmId, subAccountId) {
      return helperPost(`/admin/api/vms/${vmId}/assign`, { subAccountId });
    },
    async login(username, password) {
      const r = await accountLogin({ base: tm.clientApiBase, ca: app.ca }, { username, password });
      if (!r.ok) throw new Error(`sub account login failed: ${r.status} ${r.error}`);
      return r.refreshToken;
    },
    async ticket(refreshToken) {
      const r = await accountTicket({ base: tm.clientApiBase, ca: app.ca }, refreshToken);
      if (!r.ok) throw new Error(`ticket failed: ${r.status} ${r.error}`);
      return r.ticket;
    },
    async loginTicket(username, password) {
      return tm.ticket(await tm.login(username, password));
    },
    agentTarget(agentToken) {
      return { port: app.agentEntry.port, ca: app.ca, agentToken: () => agentToken };
    },
    connectClient(token, o) {
      return openTestConnection(`wss://localhost:${app.clientEntry.port}`, '/client', app.ca, token, o, (c) => conns.add(c));
    },
    connectAgent(token, o) {
      return openTestConnection(`wss://localhost:${app.agentEntry.port}`, '/agent', app.ca, token, { answerSetReclaim: true, answerHealth: EMPTY_HEALTH, answerAudit: true, answerUsage: [], ...o }, (c) => conns.add(c));
    },
    dropOwnerInMemory(vmId) {
      app.vms.dropOwner(vmId);
    },
    requestAgent(vmId, method, params, o) {
      return app.requestAgent(vmId, method, params, o);
    },
    get clientApiBase() {
      return `https://localhost:${app.clientEntry.port}/client/api/`;
    },
    async adminSession(creds = admin) {
      const res = await adminRequest('POST', '/admin/api/login', { body: creds });
      const set = [res.headers['set-cookie'] ?? []].flat().find((c) => c.startsWith('deepsea_admin='));
      if (res.status !== 200 || set === undefined) throw new Error(`admin login failed: ${res.status}`);
      const cookie = set.slice(0, set.indexOf(';') < 0 ? set.length : set.indexOf(';'));
      const request = (method: string, p: string, o: Omit<AdminRequestOptions, 'cookie'> = {}): Promise<AdminHttpResponse> =>
        adminRequest(method, p, { ...o, cookie });
      return {
        cookie,
        request,
        get: (p) => request('GET', p),
        post: (p, body) => request('POST', p, body === undefined ? {} : { body }),
        put: (p, body) => request('PUT', p, body === undefined ? {} : { body }),
        delete: (p, body) => request('DELETE', p, body === undefined ? {} : { body }),
      };
    },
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
    rpcs,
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
      // 自动回复时按中转端的解码不合格的请求：管理端发了中转端不收的东西，收尾时报出来（第 1 轮审查 E4）
      const rejected = [...conns].flatMap((c) => c.rejectedAutoRequests.map((f) => String((f as { method?: unknown }).method)));
      await app.close();
      await dropConns();
      rmSync(root, { recursive: true, force: true });
      if (rejected.length > 0) throw new Error(`test connections auto-rejected invalid manager requests: ${rejected.join(', ')}`);
    },
  };
  return tm;
}
