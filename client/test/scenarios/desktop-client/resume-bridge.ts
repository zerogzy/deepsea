// 接回和历史的场景测试（resume-*.int.test.ts，tasks 11.1）共用：第 11 组给桥接加的接口，"重启后"的第二个桥接，查会话状态。
//
// - 第 11 组的接口由主代理定（还没实现时 tsc 也要能过，所以经 resumeApi 按 ResumeApi 调用；实现之后签名应与它一致）：
//     resume(convs)         启动接回：调一次 session.list；有且未结束的按 lastSeq 订阅；running、pending > 0、
//                           backgroundTasks > 0 的发 turn；pending > 0 的调 session.pendingRequests，按 request_id 去重发卡片；
//                           没有或已结束的放进返回的 cleared，不订阅
//     close(sessionId, sid) 删除对话：会话在中转端存在时 session.close（不存在就跳过不报错），取消订阅，忘掉这个对话
//     dispose()             退出应用：取消所有订阅和计时器，不发任何 RPC
// - "重启后"：restartBridge 新建一个 client-core 连接和一个桥接（新的应用进程有新的连接），用例结束时关掉；
//   旧桥接调 dispose 模拟应用退出。
import { expect, onTestFinished } from 'vitest';
import { createClient } from '../../../../packages/client-core/src/index.ts';
import type { DeepSeaClient } from '../../../../packages/client-core/src/index.ts';
import type { SessionInfo, SessionState } from '../../../../packages/protocol/src/index.ts';
import { SessionBridge } from '../../../src/main/session-bridge.ts';
import type { UiPermMode } from '../../../src/main/session-bridge.ts';
import { BRIDGE_WAIT_MS } from './chat-bridge.ts';
import type { BridgeCase, BridgeEnv, BridgeOut } from './chat-bridge.ts';
import type { Json } from './chat-recording.ts';

/** resume 的一项：本机记着 sid 的对话。 */
export interface ResumeConv {
  sessionId: string;
  sid: string;
  lastSeq: number;
  perm: UiPermMode;
}

/** 第 11 组给 SessionBridge 加的方法（见文件头）。 */
export interface ResumeApi {
  resume(convs: ResumeConv[]): Promise<{ cleared: string[] }>;
  close(sessionId: string, sid?: string | null): Promise<void>;
  dispose(): void;
}

/** 按第 11 组的接口调用桥接（方法还没实现时调用会抛 TypeError）。 */
export function resumeApi(bridge: SessionBridge): ResumeApi {
  return bridge as unknown as ResumeApi;
}

/** 本用例的桥接发给这个对话的、来自会话事件的最后序号（界面存进本机记录的 lastSeq）。 */
export function lastSeqOf(c: BridgeCase): number {
  let last = 0;
  for (const o of c.out) if (o.sessionId === c.conv && o.seq !== undefined && o.seq > last) last = o.seq;
  return last;
}

/** session.list 里这个会话的一项；没有时为 undefined。 */
export async function sessionInfo(client: DeepSeaClient, sid: string): Promise<SessionInfo | undefined> {
  const { sessions } = await client.call('session.list', {});
  return sessions.find((s) => s.sid === sid);
}

/** 等 session.list 里这个会话到某个状态；state 为 'gone' 时等它不在列表里或已结束。 */
export async function waitSessionState(client: DeepSeaClient, sid: string, state: SessionState | 'gone', timeoutMs = BRIDGE_WAIT_MS): Promise<void> {
  await expect
    .poll(
      async () => {
        const s = await sessionInfo(client, sid);
        if (state === 'gone') return s === undefined || s.state === 'ended' ? 'ok' : `会话还在：${s.state}`;
        return s?.state === state ? 'ok' : `会话的状态是 ${s?.state ?? '（不在列表里）'}，等 ${state}`;
      },
      { timeout: timeoutMs, interval: 20 },
    )
    .toBe('ok');
}

/** "重启后"的桥接：自己的连接和输出。 */
export interface RestartedBridge {
  readonly client: DeepSeaClient;
  readonly bridge: SessionBridge;
  readonly api: ResumeApi;
  /** 这个桥接发出的全部输出。 */
  readonly out: BridgeOut[];
  /** 发给这个对话的 ev，按顺序。 */
  evs(conv: string): Json[];
  /** 等第 n 条（从 1 数）满足条件、发给这个对话的输出。 */
  waitEv(conv: string, match: (ev: Json) => boolean, what: string, n?: number, timeoutMs?: number): Promise<BridgeOut>;
}

/** 新建一个连接（经 appLink，和应用一样）和一个桥接，等连上；用例结束时取消订阅、关连接。 */
export async function restartBridge(env: BridgeEnv, quietMs: number): Promise<RestartedBridge> {
  const be = env.be;
  const client = createClient({ url: be.url, ca: be.ca, token: be.ticketFn(), backoff: { initialMs: 50, maxMs: 200, jitter: 0 } });
  const out: BridgeOut[] = [];
  const bridge = new SessionBridge({ emit: (o) => out.push({ ...o, at: Date.now() }), quietMs });
  onTestFinished(async () => {
    bridge.setClient(null);
    await client.close();
  });
  await client.waitConnected(5_000);
  bridge.setClient(client);
  const mine = (conv: string): BridgeOut[] => out.filter((o) => o.sessionId === conv);
  return {
    client,
    bridge,
    api: resumeApi(bridge),
    out,
    evs: (conv) => mine(conv).map((o) => o.ev as Json),
    async waitEv(conv, match, what, nth = 1, timeoutMs = BRIDGE_WAIT_MS) {
      const found = (): BridgeOut[] => mine(conv).filter((o) => match(o.ev as Json));
      await expect.poll(() => (found().length >= nth ? 'ok' : `接回的桥接还没发出第 ${nth} 条${what}`), { timeout: timeoutMs, interval: 10 }).toBe('ok');
      return found()[nth - 1]!;
    },
  };
}
