// 对话收发的桥接集成测试（chat-*.int.test.ts，p1c design.md 决策 14「场景放在哪一层」）共用的准备和断言。
//
//   const env = bridgeEnv();                         // 同一个测试文件共用一套后端和一个 client-core 连接
//                                                    // （bridgeEnv({ backend: { eventBufferSize: 4 } }) 给后端加选项）
//   test('...', async () => {
//     const c = env.begin([recording('single')], { quietMs: FAST_QUIET_MS });
//     await c.run();                                 // 照录制的第一条用户输入发
//     await c.waitEv((ev) => ev.type === 'end', ' end');
//     c.rpcs('session.open');                        // 本用例中转端收到的 session.open
//     expectReplayClean(c.replay);
//   });
//
// - 后端：startUiBackend（测试管理端、进程内中转端、claude 回放），每个用例用 useClaude 换自己的回放；
// - 桥接直接构造：new SessionBridge({ emit })，emit 收进数组（记下收到的时间）；不启动 Electron；
// - 桥接用的 DeepSeaClient 经 be.url（appLink 代理）连管理端，token 是 be.ticketFn()（每次连接换新票据，票据直连管理端取），
//   断线的用例用 be.appLink 断开、恢复；"另一个使用端"用 be.connectOtherClient()，直连管理端；
// - 中转端收到的参数看 be.manager.rpcs（从本用例开始算）；
// - 用例结束时（afterEach）：桥接 setClient(null)，结束本用例的假 claude（会话随之结束）。
import { afterAll, afterEach, beforeAll, expect } from 'vitest';
import { createClient } from '../../../../packages/client-core/src/index.ts';
import type { ClientStatus, DeepSeaClient } from '../../../../packages/client-core/src/index.ts';
import type { ReplayScript } from '../../../../packages/test-kit/src/index.ts';
import { SessionBridge } from '../../../src/main/session-bridge.ts';
import type { BridgeOutput, RunArgs, RunResult } from '../../../src/main/session-bridge.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend, UiBackendOptions } from '../../ui-kit/backend.ts';
import { recording, trackedReplay, userInputText, waitRpc } from './chat-recording.ts';
import type { Json, Rpc, RpcSource, TrackedReplay } from './chat-recording.ts';

/** 等桥接发出 ev、中转端收到 RPC 的期限（不含"安静 3 秒"那段；那几个用例自己给期限）。 */
export const BRIDGE_WAIT_MS = 3_000;
/**
 * 不需要证明"安静满 3 秒"的用例用的安静期：只为提速，不改变规则（收到 result、无待回答请求、无后台任务，再安静满这么久才结束）。
 * 依赖它的时间关系（故障里的延迟）都取它的好几倍。
 */
export const FAST_QUIET_MS = 200;

/** 桥接发出的一条，加上收到的时间。 */
export interface BridgeOut extends BridgeOutput {
  at: number;
}

export interface BridgeCase {
  readonly be: UiBackend;
  /** 桥接用的连接（经 appLink）。 */
  readonly client: DeepSeaClient;
  readonly bridge: SessionBridge;
  readonly replay: TrackedReplay;
  /** 本用例的本机对话 ID。 */
  readonly conv: string;
  /** 桥接发出的全部输出，按顺序。 */
  readonly out: BridgeOut[];
  /** 本用例中转端收到的 RPC。 */
  readonly rpcs: RpcSource;
  /** 开一轮：默认照第一份录制的第一条用户输入、工作目录为沙箱、权限模式"默认"、不开计划模式。 */
  run(args?: Partial<RunArgs>): Promise<RunResult>;
  /** 发给本对话的 ev，按顺序。 */
  evs(): Json[];
  /** 等第 n 条（从 1 数）满足条件、发给本对话的输出，返回它。 */
  waitEv(match: (ev: Json) => boolean, what: string, n?: number, timeoutMs?: number): Promise<BridgeOut>;
  /** 第二个使用端（直连网关，第一次调用时连上）。 */
  other(): Promise<DeepSeaClient>;
}

export interface BridgeEnv {
  readonly be: UiBackend;
  readonly client: DeepSeaClient;
  /** client 的状态变化记录（断线的用例用）。 */
  readonly statuses: ClientStatus[];
  /** 开始一个用例：换回放，新建一个桥接。 */
  begin(scripts: ReplayScript[], options?: { quietMs?: number }): BridgeCase;
}

export interface BridgeEnvOptions {
  /** 后端的其他选项（中转端的 eventBufferSize、findConversation 等），整个测试文件共用。 */
  backend?: Omit<UiBackendOptions, 'claude'>;
}

/** 注册 beforeAll、afterEach、afterAll：同一个测试文件共用一套后端和一个连接。 */
export function bridgeEnv(options: BridgeEnvOptions = {}): BridgeEnv {
  let be: UiBackend | undefined;
  let client: DeepSeaClient | undefined;
  let other: DeepSeaClient | undefined;
  let current: BridgeCase | undefined;
  let n = 0;
  const statuses: ClientStatus[] = [];

  beforeAll(async () => {
    // 起后端时的回放不会被用到：每个用例 begin 时换成自己的
    be = await startUiBackend({ ...options.backend, claude: recording('single') });
    client = createClient({ url: be.url, ca: be.ca, token: be.ticketFn(), backoff: { initialMs: 50, maxMs: 200, jitter: 0 } });
    client.onStatus((s) => statuses.push(s));
    await client.waitConnected(5_000);
  });

  afterEach(async () => {
    const c = current;
    current = undefined;
    if (c === undefined) return;
    c.bridge.setClient(null);
    // 结束本用例的假 claude（停在录制里等下一条输入的那些），会话随之结束。
    // 不用 session.close：中转端会先等 claude 自己退出，停在等输入处的回放要等到它的期限才被结束，每个用例白等几秒。
    for (const s of c.replay.seq.spawns) s.proc.kill();
  });

  afterAll(async () => {
    await other?.close();
    await client?.close();
    await be?.close();
  });

  return {
    get be() {
      return be!;
    },
    get client() {
      return client!;
    },
    statuses,
    begin(scripts, options = {}) {
      const backend = be!;
      const replay = trackedReplay(scripts);
      backend.useClaude(replay.seq);
      const from = backend.manager.rpcs.length;
      const out: BridgeOut[] = [];
      const bridge = new SessionBridge({ emit: (o) => out.push({ ...o, at: Date.now() }), ...(options.quietMs !== undefined ? { quietMs: options.quietMs } : {}) });
      bridge.setClient(client!);
      const conv = `deepsea-test-conv-${++n}`;
      const rpcs: RpcSource = (method) =>
        backend.manager.rpcs
          .slice(from)
          .filter((r) => method === undefined || r.method === method)
          .map((r): Rpc => ({ method: r.method, params: (r.params ?? {}) as Json }));
      const mine = (): BridgeOut[] => out.filter((o) => o.sessionId === conv);
      const c: BridgeCase = {
        be: backend,
        client: client!,
        bridge,
        replay,
        conv,
        out,
        rpcs,
        run(args = {}) {
          return bridge.run({ sessionId: conv, prompt: userInputText(scripts[0]!), cwd: backend.sandbox.home, perm: 'manual', plan: false, ...args });
        },
        evs: () => mine().map((o) => o.ev as Json),
        async waitEv(match, what, nth = 1, timeoutMs = BRIDGE_WAIT_MS) {
          const found = (): BridgeOut[] => mine().filter((o) => match(o.ev as Json));
          await expect.poll(() => (found().length >= nth ? 'ok' : `桥接还没发出第 ${nth} 条${what}`), { timeout: timeoutMs, interval: 10 }).toBe('ok');
          return found()[nth - 1]!;
        },
        async other() {
          other ??= await backend.connectOtherClient();
          return other;
        },
      };
      current = c;
      return c;
    },
  };
}

// ---------- ev ----------

export const evType =
  (type: string) =>
  (ev: Json): boolean =>
    ev.type === type;

/** evs 里从 from 开始第一条满足条件的下标，没有时为 -1。 */
export function indexOfEv(evs: Json[], match: (ev: Json) => boolean, from = 0): number {
  for (let i = from; i < evs.length; i++) if (match(evs[i]!)) return i;
  return -1;
}

/** text ev 拼起来的回复文本。 */
export function textOf(evs: Json[]): string {
  return evs
    .filter((e) => e.type === 'text')
    .map((e) => String(e.text))
    .join('');
}

/** 本用例的会话 sid：第一条 session.send 的参数里的。 */
export async function caseSid(c: BridgeCase): Promise<string> {
  const p = await waitRpc(c.rpcs, 'session.send', BRIDGE_WAIT_MS);
  expect(typeof p.sid).toBe('string');
  return p.sid as string;
}
