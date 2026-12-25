// 场景测试：session-event-stream / 暂停的连接改为按游标推送、中转端自己积压时改为按游标推送、
// 按游标推送时事件被挤出缓冲要通知（p1b-files-and-streams）
// 依据：specs/session-event-stream/spec.md；design.md 决策 10、决策 15「事件推送的场景」；
// 接口 agent/src/events.ts（SessionEvents）、agent/src/flow-control.ts（FlowControl）。
//
// 在 SessionEvents 这一层测（决策 15）：send 是假的发送函数，记下每条事件；flow 是测试里写的假 FlowControl，
// 暂停和恢复由测试手动触发，积压可以手动设置，也可以按已发字节累加、按时间减少。
// onLost(cid, oldestSeq) 对应规格里的 subscription_lost：中转端由调用方把它发成
// {"ch":"ctl","type":"subscription_lost","cid","sid","oldestSeq"}，sid 是构造 SessionEvents 时给的那个。
import { encodeFrame } from '@deepsea/protocol';
import type { AgentSessionEvent } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { REPLAY_PAUSE_BYTES, REPLAY_RETRY_MS, SessionEvents } from '../../../src/events.ts';
import type { FlowControl } from '../../../src/flow-control.ts';

const SID = 'deepsea-test-sid-cursor';

/** 负面断言（"不发"）前等待的时间：远大于 REPLAY_RETRY_MS，给异步的游标足够的机会出错。 */
const QUIET_MS = 20 * REPLAY_RETRY_MS;

function range(first: number, n: number): number[] {
  return Array.from({ length: n }, (_, i) => first + i);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 短轮询等条件成立；超时抛错，带上说明。 */
async function waitUntil(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await sleep(1);
  }
}

function frameBytes(e: AgentSessionEvent): number {
  return Buffer.byteLength(encodeFrame(e), 'utf8');
}

/** 假的 FlowControl：暂停、恢复由测试触发；积压手动设置，或由假 send 累加、定时器减少。 */
class FakeFlow implements FlowControl {
  backlogBytes = 0;
  private readonly paused = new Set<string>();
  private readonly listeners = new Map<string, Set<() => void>>();

  isPaused(cid: string): boolean {
    return this.paused.has(cid);
  }

  backlog(): number {
    return this.backlogBytes;
  }

  onResume(cid: string, listener: () => void): () => void {
    let set = this.listeners.get(cid);
    if (!set) this.listeners.set(cid, (set = new Set()));
    // 同一个函数登记两次也要各自独立：包一层
    const entry = (): void => listener();
    set.add(entry);
    return () => {
      this.listeners.get(cid)?.delete(entry);
    };
  }

  /** 模拟收到 client_flow paused: true。 */
  pause(cid: string): void {
    this.paused.add(cid);
  }

  /** 模拟收到 client_flow paused: false：清除暂停，通知一次已登记的监听，之后注销。 */
  resume(cid: string): void {
    this.paused.delete(cid);
    const set = this.listeners.get(cid);
    this.listeners.delete(cid);
    if (set) for (const l of set) l();
  }
}

interface Env {
  ev: SessionEvents;
  flow: FakeFlow;
  sent: AgentSessionEvent[];
  lost: [string, number][];
  seqs(cid: string): number[];
}

function setup(capacity = 1000, onSend?: (e: AgentSessionEvent, flow: FakeFlow) => void): Env {
  const flow = new FakeFlow();
  const sent: AgentSessionEvent[] = [];
  const lost: [string, number][] = [];
  const ev = new SessionEvents(
    SID,
    capacity,
    (e) => {
      onSend?.(e, flow);
      sent.push(e);
    },
    flow,
    (cid, oldestSeq) => lost.push([cid, oldestSeq]),
  );
  const seqs = (cid: string): number[] => sent.filter((e) => e.cid === cid).map((e) => e.seq);
  return { ev, flow, sent, lost, seqs };
}

function publishN(ev: SessionEvents, n: number): void {
  for (let i = 0; i < n; i++) ev.publish({ type: 'deepsea_test', n: ev.lastSeq + 1 });
}

const timers: ReturnType<typeof setInterval>[] = [];
afterEach(() => {
  for (const t of timers.splice(0)) clearInterval(t);
});

describe('session-event-stream / 暂停的连接改为按游标推送', () => {
  /** 场景「暂停期间不发」的步骤：c1 实时订阅后被暂停，会话产生 5 条事件。 */
  async function pausedWithFive(): Promise<Env> {
    const env = setup();
    await env.ev.subscribe('c1', 0);
    expect(env.ev.stateOf('c1')).toBe('live');
    env.flow.pause('c1');
    publishN(env.ev, 5);
    expect(env.ev.lastSeq).toBe(5);
    await sleep(QUIET_MS);
    return env;
  }

  test('暂停期间不发：c1 被暂停后会话产生 5 条事件，一条也不发给 c1', async () => {
    const { seqs, sent } = await pausedWithFive();
    expect(seqs('c1')).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('恢复后接着发：c1 恢复后又产生 1 条事件，按序收到暂停期间的 5 条和新的 1 条，连续不重复', async () => {
    const { ev, flow, seqs } = await pausedWithFive();
    // 前提：暂停期间确实没发
    expect(seqs('c1')).toEqual([]);

    flow.resume('c1');
    ev.publish({ type: 'deepsea_test', n: 6 });
    await waitUntil(() => seqs('c1').length >= 6, 'c1 收到 6 条事件');
    await sleep(QUIET_MS);
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5, 6]);

    // 追上之后恢复实时推送：新事件在 publish 时直接发出
    expect(ev.stateOf('c1')).toBe('live');
    ev.publish({ type: 'deepsea_test', n: 7 });
    expect(seqs('c1')).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  test('其他订阅者不受影响：只有 c1 被暂停，c2 立即收到新事件，c1 收不到', async () => {
    const { ev, flow, seqs } = setup();
    await ev.subscribe('c1', 0);
    await ev.subscribe('c2', 0);
    flow.pause('c1');

    ev.publish({ type: 'deepsea_test', n: 1 });
    // "立即"：publish 返回时 c2 已经收到
    expect(seqs('c2')).toEqual([1]);
    publishN(ev, 2);
    expect(seqs('c2')).toEqual([1, 2, 3]);

    await sleep(QUIET_MS);
    expect(seqs('c1')).toEqual([]);
    expect(seqs('c2')).toEqual([1, 2, 3]);
  });

  test('补发中被暂停：afterSeq 0 订阅已有 100 条事件的会话，补发中暂停再恢复，收到 1 到最新连续不重复，订阅在补发完成后完成', async () => {
    const PAUSE_AFTER = 30;
    const { ev, flow, seqs } = setup(1000, (e, f) => {
      // 补发到第 PAUSE_AFTER 条时，中转端收到 c1 的暂停通知
      if (e.cid === 'c1' && e.seq === PAUSE_AFTER) f.pause('c1');
    });
    publishN(ev, 100);

    let done = false;
    let seqsWhenDone: number[] | undefined;
    const p = ev.subscribe('c1', 0).then(() => {
      done = true;
      seqsWhenDone = seqs('c1');
    });

    await sleep(QUIET_MS);
    // 暂停后补发停下：只发出了暂停之前的那些，订阅还没完成
    const before = seqs('c1');
    expect(before.length).toBeGreaterThanOrEqual(PAUSE_AFTER);
    expect(before.length).toBeLessThan(100);
    expect(before).toEqual(range(1, before.length));
    expect(done).toBe(false);
    expect(ev.stateOf('c1')).toBe('replaying');

    // 暂停期间会话又产生 3 条
    publishN(ev, 3);
    await sleep(QUIET_MS);
    expect(seqs('c1')).toEqual(before);
    expect(done).toBe(false);

    flow.resume('c1');
    await p;
    // 订阅完成时，补发（含暂停期间的新事件）已全部发出
    expect(seqsWhenDone).toEqual(range(1, 103));
    expect(ev.stateOf('c1')).toBe('live');

    ev.publish({ type: 'deepsea_test', n: 104 });
    expect(seqs('c1')).toEqual(range(1, 104));
  });
});

describe('session-event-stream / 中转端自己积压时改为按游标推送', () => {
  test('一条大事件推给多个订阅者：8 个订阅者都按序收到约 4 MiB 的事件，积压始终不超过 1 MiB 加一帧', async () => {
    // "中转端和管理端的连接没有断开"在这一层没有对应物：SessionEvents 不管连接，只看积压。
    // 这里保证积压不超过 1 MiB 加一帧，远低于断开上限，所以连接不会因此断开。
    const preSend: number[] = [];
    const postSend: number[] = [];
    let maxFrame = 0;
    const { ev, flow, seqs } = setup(1000, (e, f) => {
      const bytes = frameBytes(e);
      maxFrame = Math.max(maxFrame, bytes);
      preSend.push(f.backlogBytes);
      f.backlogBytes += bytes;
      postSend.push(f.backlogBytes);
    });
    const cids = range(1, 8).map((i) => `c${i}`);
    for (const cid of cids) await ev.subscribe(cid, 0);

    // 模拟管理端在读：每毫秒读走 256 KiB
    timers.push(
      setInterval(() => {
        flow.backlogBytes = Math.max(0, flow.backlogBytes - 256 * 1024);
      }, 1),
    );

    const big = { type: 'assistant', text: 'x'.repeat(4 * 1024 * 1024) };
    ev.publish(big);
    ev.publish({ type: 'deepsea_test', n: 2 });

    await waitUntil(() => cids.every((c) => seqs(c).length >= 2), '8 个订阅者都收到 2 条事件', 20000);
    await sleep(QUIET_MS);

    for (const cid of cids) expect(seqs(cid)).toEqual([1, 2]);
    // 前提：确实是一条约 4 MiB 的事件帧，8 份加起来远超 1 MiB
    expect(maxFrame).toBeGreaterThan(4 * 1024 * 1024);
    expect(maxFrame).toBeLessThan(4 * 1024 * 1024 + 4096);
    // 每发一个之前都看积压：不低于 1 MiB 就不发
    for (const b of preSend) expect(b).toBeLessThan(REPLAY_PAUSE_BYTES);
    expect(Math.max(...postSend)).toBeLessThanOrEqual(REPLAY_PAUSE_BYTES + maxFrame);
  });

  test('积压高时新事件先不发：积压不低于 1 MiB 时产生的新事件不发给任何订阅者，降下来后每个订阅者按序收到', async () => {
    const { ev, flow, sent, seqs } = setup();
    await ev.subscribe('c1', 0);
    await ev.subscribe('c2', 0);
    ev.publish({ type: 'deepsea_test', n: 1 });
    expect(seqs('c1')).toEqual([1]);
    expect(seqs('c2')).toEqual([1]);

    flow.backlogBytes = REPLAY_PAUSE_BYTES; // 正好 1 MiB 也算"不低于"
    ev.publish({ type: 'deepsea_test', n: 2 });
    ev.publish({ type: 'deepsea_test', n: 3 });
    await sleep(QUIET_MS);
    expect(sent.map((e) => e.seq)).toEqual([1, 1]);

    flow.backlogBytes = REPLAY_PAUSE_BYTES - 1;
    await waitUntil(() => seqs('c1').length >= 3 && seqs('c2').length >= 3, '两个订阅者都收到 3 条');
    await sleep(QUIET_MS);
    expect(seqs('c1')).toEqual([1, 2, 3]);
    expect(seqs('c2')).toEqual([1, 2, 3]);

    // 追上后恢复实时推送
    expect(ev.stateOf('c1')).toBe('live');
    expect(ev.stateOf('c2')).toBe('live');
    ev.publish({ type: 'deepsea_test', n: 4 });
    expect(seqs('c1')).toEqual([1, 2, 3, 4]);
    expect(seqs('c2')).toEqual([1, 2, 3, 4]);
  });
});

describe('session-event-stream / 按游标推送时事件被挤出缓冲要通知', () => {
  const CAPACITY = 10;

  /** 场景「暂停太久」的步骤：保留上限 10，c1 被暂停期间会话产生 15 条事件。 */
  async function pausedTooLong(): Promise<Env> {
    const env = setup(CAPACITY);
    await env.ev.subscribe('c1', 0);
    env.flow.pause('c1');
    publishN(env.ev, 15);
    return env;
  }

  test('暂停太久：保留上限 10、暂停期间产生 15 条，通知 subscription_lost（cid、oldestSeq），之后的事件不发给 c1', async () => {
    const { ev, flow, lost, seqs } = await pausedTooLong();
    // c1 下一条要发的是 1；第 11 条存入时 1 被挤出，这时保留的最早序号是 2。之后不再重复通知。
    expect(lost).toEqual([['c1', 2]]);
    expect(ev.stateOf('c1')).toBeUndefined();

    // 之后再产生的事件不发给 c1，即使它恢复了也不发（直到重新订阅）
    publishN(ev, 2);
    flow.resume('c1');
    publishN(ev, 2);
    await sleep(QUIET_MS);
    expect(seqs('c1')).toEqual([]);
    expect(lost).toEqual([['c1', 2]]);
  });

  test('重新订阅后恢复：c1 恢复后以 oldestSeq - 1 重新订阅，从 oldestSeq 起按序收到保留范围内的全部事件，之后接着收到新事件', async () => {
    const { ev, flow, lost, seqs } = await pausedTooLong();
    // 前提：上一个场景的结果
    expect(lost).toEqual([['c1', 2]]);
    expect(seqs('c1')).toEqual([]);

    flow.resume('c1');
    // 通知里的 oldestSeq 是通知那一刻的；之后又有事件被挤出，重新订阅用当前保留的最早序号
    const oldestSeq = ev.lastSeq - CAPACITY + 1;
    expect(oldestSeq).toBe(6);
    await ev.subscribe('c1', oldestSeq - 1);
    expect(seqs('c1')).toEqual(range(6, 10));
    expect(ev.stateOf('c1')).toBe('live');

    ev.publish({ type: 'deepsea_test', n: 16 });
    expect(seqs('c1')).toEqual(range(6, 11));
    expect(lost).toEqual([['c1', 2]]);
  });
});
