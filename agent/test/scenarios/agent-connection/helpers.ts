// 中转端连接场景测试共用的小工具（不是测试文件）。只依赖接口定义、测试脚手架和协议包，不依赖中转端实现。
import type { SessionState } from '@deepsea/protocol';
import { startAgentConnection } from '../../../src/connection.ts';
import type { AgentConnection, AgentConnectionOptions, AgentLogger, MethodHandlers } from '../../../src/connection.ts';

export interface LogEntry {
  level: 'info' | 'warn' | 'error';
  event: string;
  fields: Record<string, unknown>;
  /** 记录时的 Date.now()。 */
  at: number;
}

/** 收集中转端日志的 logger。 */
export class LogCollector {
  readonly entries: LogEntry[] = [];
  private readonly waiters = new Set<() => void>();
  readonly logger: AgentLogger;

  constructor() {
    const push = (level: LogEntry['level']) => (event: string, fields: Record<string, unknown> = {}) => {
      this.entries.push({ level, event, fields, at: Date.now() });
      for (const w of [...this.waiters]) w();
    };
    this.logger = { info: push('info'), warn: push('warn'), error: push('error') };
  }

  /** 日志全文（用于断言不含 token）。 */
  text(): string {
    return JSON.stringify(this.entries);
  }

  /** 事件名为 event 的日志（可只看下标 from 之后的）。 */
  all(event: string, from = 0): LogEntry[] {
    return this.entries.slice(from).filter((e) => e.event === event);
  }

  /** 等下标 from 之后出现第一条事件名为 event、满足条件的日志。 */
  waitFor(event: string, options: { from?: number; timeoutMs?: number; where?: (e: LogEntry) => boolean } = {}): Promise<LogEntry> {
    const { from = 0, timeoutMs = 5000, where = () => true } = options;
    return this.waitUntil(() => this.entries.slice(from).find((e) => e.event === event && where(e)), timeoutMs, `agent log "${event}"`);
  }

  /** 等下标 from 之后事件名为 event 的日志至少有 n 条，返回这些日志。 */
  waitForCount(event: string, n: number, options: { from?: number; timeoutMs?: number } = {}): Promise<LogEntry[]> {
    const { from = 0, timeoutMs = 5000 } = options;
    return this.waitUntil(
      () => {
        const hits = this.all(event, from);
        return hits.length >= n ? hits : undefined;
      },
      timeoutMs,
      `${n} agent logs "${event}"`,
    );
  }

  private waitUntil<T>(probe: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const v = probe();
        if (v === undefined) return false;
        done();
        resolve(v);
        return true;
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`no ${what} within ${timeoutMs} ms`));
      }, timeoutMs);
      const waiter = (): void => void check();
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      if (!check()) this.waiters.add(waiter);
    });
  }
}

/** P1a 起 session.open 和 session.list 的结果带 Claude 对话 ID；这里的假会话按 sid 编一个固定的。 */
/** 假会话表在 session.list 里每项都带的 P1c 字段（p1c design.md 决策 7），取固定值。 */
export const FAKE_LISTED_SETTINGS = { cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 } as const;

export function fakeClaudeSessionId(sid: string): string {
  return `00000000-0000-4000-8000-${sid.replace(/\D/g, '').padStart(12, '0').slice(-12)}`;
}

/** 测试自己维护的会话表：session.open 往里加，session.list 列出。 */
export class FakeSessions {
  readonly sessions = new Map<string, { state: SessionState; lastSeq: number }>();
  private n = 0;

  handlers(): Partial<MethodHandlers> {
    return {
      'session.open': () => {
        const sid = `sess-${++this.n}`;
        this.sessions.set(sid, { state: 'idle', lastSeq: 0 });
        return { sid, claudeSessionId: fakeClaudeSessionId(sid), attached: false };
      },
      'session.list': () => ({
        sessions: [...this.sessions].map(([sid, s]) => ({ sid, state: s.state, lastSeq: s.lastSeq, claudeSessionId: fakeClaudeSessionId(sid), pending: 0, ...FAKE_LISTED_SETTINGS })),
      }),
    };
  }
}

/** 测试结束时按相反顺序执行的清理函数。 */
export class Cleanups {
  private readonly fns: Array<() => Promise<void> | void> = [];
  add(fn: () => Promise<void> | void): void {
    this.fns.push(fn);
  }
  async run(): Promise<void> {
    for (const fn of this.fns.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // 清理失败不掩盖测试本身的结果
      }
    }
  }
}

/** 启动中转端连接，并登记到清理列表。 */
export function startAgent(cleanups: Cleanups, options: AgentConnectionOptions): AgentConnection {
  const conn = startAgentConnection(options);
  cleanups.add(() => conn.close());
  return conn;
}

/** 相邻两项的差。 */
export function gaps(times: number[]): number[] {
  return times.slice(1).map((t, i) => t - times[i]!);
}

/** 轮询等条件成立。 */
export async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 假凭据：格式像 token，但不对任何网关有效。 */
export const FAKE_WRONG_TOKEN = 'deepsea-fake-wrong-token-7f3c9a1e5b2d4c6f8a0b1c2d3e4f5a6b';

/** 计时余量：定时器和本机握手的抖动。 */
export const TIMING_SLACK_MS = 300;
