// 中转端的 Claude 授权（p2-manager design.md 决策 12，规格 claude-sign-in）：agent.signIn.start / submit / cancel 的状态。
// 同一时刻最多一次授权（一个 claude auth login 进程）。
//
// start：
//   1. 有进行中的授权就先结束它（它没完成的 start、submit 以 cancelled 失败）；建临时目录期间来了更新的 start 或 cancel，
//      这一次以 cancelled 失败、删掉目录、不起进程，不影响新的那次；
//   2. 建 BROWSER 脚本（claude-sign-in-browser.ts），以管道启动 `claude auth login --claudeai`，环境是中转端的子进程环境
//      加 BROWSER，stdin 保持打开；
//   3. 逐行扫 stdout、stderr（去掉 ANSI 控制序列）和 BROWSER 记下的行（每 browserPollMs 看一次），第一条合格的链接作为结果；
//   4. linkMs 内没有，或者进程先退出了，结束进程，回 SIGN_IN_FAILED no_link。
//   从 start 起满 loginMs 结束进程，之后提交回 not_started。
// submit {code}：
//   - 没有进行中的授权（或还没拿到链接）回 not_started；code 不合格（空、含空白或控制字符、超过 4096 个字符）回 BAD_REQUEST，
//     上一次提交还在等时回 BAD_REQUEST，这两种都不写 stdin；
//   - 写入 code + '\n' 后等：退出码 0 → {}；退出码非 0 → code_rejected；出现 "doesn't look like the full code" →
//     incomplete_code，进程留着，可以再提交；submitMs 内都没有 → 结束进程，回 timeout。
// cancel：结束进程，回 {}（没有进行中的授权也回 {}）。
// close（中转端关闭）：结束进程，删掉 BROWSER 的临时目录。
//
// code 和 claude 的输出（里面有授权链接）都不进日志；错误信息是固定的文字。授权结束（成功、失败、超时、取消）就删掉
// BROWSER 的临时目录。结束进程只按 PID 和进程组（claude-command-process.ts）。
import { StringDecoder } from 'node:string_decoder';
import { rpcError } from '@deepsea/protocol';
import type { SignInFailReason } from '@deepsea/protocol';
import type { CliProcess, SpawnClaudeCli } from '../claude-cli.ts';
import { RpcFailure } from '../connection.ts';
import type { AgentLogger } from '../connection.ts';
import { LINK_TIMEOUT_MS, LOGIN_TIMEOUT_MS, SUBMIT_TIMEOUT_MS, isIncompleteCodeMessage, isValidCode, parseSignInLink } from './claude-pasted-code-login.ts';
import { killLeftoverLoginGroup, spawnLoginProcess, terminateLoginProcess } from './claude-command-process.ts';
import { prepareSignInBrowser } from './claude-sign-in-browser.ts';
import type { SignInBrowser } from './claude-sign-in-browser.ts';

export interface SignInTimeouts {
  /** 从 start 起多久结束进程，默认 LOGIN_TIMEOUT_MS（10 分钟）。 */
  loginMs: number;
  /** start 后多久找不到链接回 no_link，默认 LINK_TIMEOUT_MS（60 秒）。 */
  linkMs: number;
  /** submit 后最多等多久，默认 SUBMIT_TIMEOUT_MS（60 秒）。 */
  submitMs: number;
  /** 多久看一次 BROWSER 记下的行，默认 500 毫秒。 */
  browserPollMs: number;
}

export const DEFAULT_SIGN_IN_TIMEOUTS: SignInTimeouts = {
  loginMs: LOGIN_TIMEOUT_MS,
  linkMs: LINK_TIMEOUT_MS,
  submitMs: SUBMIT_TIMEOUT_MS,
  browserPollMs: 500,
};

/** 没换行的一行最多留这么多字符，超出的丢掉（只防内存无限增长，链接和提示都远短于它）。 */
const MAX_PARTIAL_LINE = 64 * 1024;

export interface SignInManagerOptions {
  spawnCli: SpawnClaudeCli;
  /** 中转端的子进程环境（每次 start 时取），再加上 BROWSER。 */
  env: () => Record<string, string | undefined>;
  timeouts?: Partial<SignInTimeouts>;
  /** BROWSER 临时目录建在哪个目录下，默认系统临时目录。测试传 deepsea-test- 开头的临时目录。 */
  browserParentDir?: string;
  logger?: AgentLogger;
}

const FAIL_MESSAGES: Record<SignInFailReason, string> = {
  no_link: 'no sign-in link found',
  code_rejected: 'the code was not accepted',
  incomplete_code: 'the code is incomplete',
  timeout: 'sign-in timed out',
  not_started: 'no sign-in in progress',
  cancelled: 'sign-in was cancelled',
};

function signInFailed(reason: SignInFailReason): RpcFailure {
  return new RpcFailure(rpcError('SIGN_IN_FAILED', FAIL_MESSAGES[reason], { reason }));
}

interface Waiter<T> {
  resolve(value: T): void;
  reject(err: RpcFailure): void;
}

/** 一次授权（一个 claude auth login 进程）。 */
interface Attempt {
  readonly proc: CliProcess;
  readonly browser: SignInBrowser;
  readonly timers: Set<ReturnType<typeof setTimeout>>;
  poll: ReturnType<typeof setInterval> | undefined;
  /** 还在等链接的 start。 */
  starting: Waiter<{ url: string }> | undefined;
  /** 链接已交出去。 */
  linked: boolean;
  /** 还在等结果的 submit。 */
  submitting: Waiter<Record<string, never>> | undefined;
  submitTimer: ReturnType<typeof setTimeout> | undefined;
  exited: boolean;
  ended: boolean;
  /** BROWSER 已读过的行数。 */
  browserLines: number;
  /** 删临时目录的 Promise（结束后才有）。 */
  disposed: Promise<void> | undefined;
}

export class SignInManager {
  readonly #opts: SignInManagerOptions;
  readonly #t: SignInTimeouts;
  #current: Attempt | undefined;
  /** start、cancel 各加一：start 建完临时目录回来时代号不是自己的，说明期间有更新的 start 或 cancel。 */
  #gen = 0;
  #closed = false;
  /** 结束了、临时目录还没删完的授权（close 时等它们）。 */
  readonly #disposing = new Set<Promise<void>>();

  constructor(opts: SignInManagerOptions) {
    this.#opts = opts;
    this.#t = { ...DEFAULT_SIGN_IN_TIMEOUTS, ...opts.timeouts };
  }

  /** agent.signIn.start（见文件头）。 */
  async start(): Promise<{ url: string }> {
    // 一进来就取代号：建临时目录期间来了更新的 start 或 cancel，代号就变了，这一次作废
    const gen = ++this.#gen;
    if (this.#current !== undefined) this.#end(this.#current, 'cancelled');
    if (this.#closed) throw signInFailed('cancelled');
    const browser = await prepareSignInBrowser(this.#opts.browserParentDir);
    if (this.#closed || gen !== this.#gen) {
      // 建目录期间中转端关了，或者又来了 start、cancel：这一次作废（进程还没起），不影响新的那次
      await browser.dispose().catch(() => {});
      throw signInFailed('cancelled');
    }
    let proc: CliProcess;
    try {
      proc = spawnLoginProcess(this.#opts.spawnCli, { ...this.#opts.env(), BROWSER: browser.path });
    } catch {
      await browser.dispose().catch(() => {});
      this.#opts.logger?.warn('sign_in_ended', { reason: 'no_link', spawn: 'failed' });
      throw signInFailed('no_link');
    }
    const a: Attempt = {
      proc,
      browser,
      timers: new Set(),
      poll: undefined,
      starting: undefined,
      linked: false,
      submitting: undefined,
      submitTimer: undefined,
      exited: false,
      ended: false,
      browserLines: 0,
      disposed: undefined,
    };
    this.#current = a;
    this.#opts.logger?.info('sign_in_started');
    const result = new Promise<{ url: string }>((resolve, reject) => {
      a.starting = { resolve, reject };
    });
    this.#watch(a);
    this.#timer(a, this.#t.loginMs, () => this.#end(a, 'timeout'));
    this.#timer(a, this.#t.linkMs, () => {
      if (!a.linked) this.#end(a, 'no_link');
    });
    a.poll = setInterval(() => void this.#pollBrowser(a), this.#t.browserPollMs);
    return result;
  }

  /** agent.signIn.submit（见文件头）。 */
  submit(code: string): Promise<Record<string, never>> {
    const a = this.#current;
    if (a === undefined || a.ended || !a.linked) return Promise.reject(signInFailed('not_started'));
    if (typeof code !== 'string' || !isValidCode(code)) return Promise.reject(new RpcFailure(rpcError('BAD_REQUEST', 'invalid sign-in code')));
    if (a.submitting !== undefined) return Promise.reject(new RpcFailure(rpcError('BAD_REQUEST', 'a sign-in code is already being checked')));
    const result = new Promise<Record<string, never>>((resolve, reject) => {
      a.submitting = { resolve, reject };
    });
    a.submitTimer = this.#timer(a, this.#t.submitMs, () => this.#end(a, 'timeout'));
    a.proc.stdin.write(`${code}\n`);
    return result;
  }

  /** agent.signIn.cancel：结束进行中的授权（没有也回 {}）。 */
  cancel(): Record<string, never> {
    // 还在建临时目录的 start 也作废
    this.#gen++;
    if (this.#current !== undefined) this.#end(this.#current, 'cancelled');
    return {};
  }

  /** 中转端关闭：结束进程，等临时目录删完。 */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#current !== undefined) this.#end(this.#current, 'cancelled');
    await Promise.all([...this.#disposing]);
  }

  #timer(a: Attempt, ms: number, fn: () => void): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      a.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    a.timers.add(t);
    return t;
  }

  #watch(a: Attempt): void {
    const onLine = (line: string): void => this.#onLine(a, line);
    lines(a.proc.stdout, onLine);
    lines(a.proc.stderr, onLine);
    a.proc.stdin.on('error', () => {});
    a.proc.once('error', () => this.#onExit(a, null));
    a.proc.once('exit', (code) => this.#onExit(a, code));
  }

  #onLine(a: Attempt, line: string): void {
    if (a.ended) return;
    if (!a.linked) {
      const url = parseSignInLink(line);
      if (url !== null) this.#linkFound(a, url, 'output');
      return;
    }
    if (a.submitting !== undefined && isIncompleteCodeMessage(line)) {
      const w = a.submitting;
      this.#clearSubmit(a);
      this.#opts.logger?.info('sign_in_incomplete_code');
      w.reject(signInFailed('incomplete_code'));
    }
  }

  async #pollBrowser(a: Attempt): Promise<void> {
    if (a.ended || a.linked) return;
    const all = await a.browser.readLines();
    if (a.ended || a.linked) return;
    const fresh = all.slice(a.browserLines);
    a.browserLines = all.length;
    for (const line of fresh) {
      const url = parseSignInLink(line);
      if (url !== null) {
        this.#linkFound(a, url, 'browser');
        return;
      }
    }
  }

  #linkFound(a: Attempt, url: string, source: 'output' | 'browser'): void {
    a.linked = true;
    if (a.poll !== undefined) clearInterval(a.poll);
    a.poll = undefined;
    const w = a.starting;
    a.starting = undefined;
    this.#opts.logger?.info('sign_in_link_found', { source });
    w?.resolve({ url });
  }

  #clearSubmit(a: Attempt): void {
    a.submitting = undefined;
    if (a.submitTimer !== undefined) {
      clearTimeout(a.submitTimer);
      a.timers.delete(a.submitTimer);
      a.submitTimer = undefined;
    }
  }

  #onExit(a: Attempt, code: number | null): void {
    if (a.exited) return;
    a.exited = true;
    if (a.ended) return;
    // claude 自己退出了（成功、被拒或别的原因）：它起的后台子进程还在同一个进程组里，一起结束
    killLeftoverLoginGroup(a.proc);
    if (a.submitting !== undefined) {
      const w = a.submitting;
      this.#clearSubmit(a);
      if (code === 0) {
        this.#finish(a, 'succeeded');
        w.resolve({});
      } else {
        this.#finish(a, 'code_rejected');
        w.reject(signInFailed('code_rejected'));
      }
      return;
    }
    // 还没拿到链接就退出了：no_link；拿到链接、没在提交时退出了：之后提交回 not_started
    this.#end(a, a.linked ? 'not_started' : 'no_link');
  }

  /** 进程已经自己退出（成功或被拒）：收尾。留下的后台子进程已在 #onExit 里按进程组结束。 */
  #finish(a: Attempt, outcome: 'succeeded' | 'code_rejected'): void {
    a.ended = true;
    this.#cleanup(a);
    this.#opts.logger?.info(outcome === 'succeeded' ? 'sign_in_succeeded' : 'sign_in_ended', outcome === 'succeeded' ? undefined : { reason: outcome });
  }

  /** 结束这次授权：结束进程，没完成的 start、submit 以 reason 失败。 */
  #end(a: Attempt, reason: SignInFailReason): void {
    if (a.ended) return;
    a.ended = true;
    if (!a.exited) terminateLoginProcess(a.proc);
    const starting = a.starting;
    const submitting = a.submitting;
    a.starting = undefined;
    this.#clearSubmit(a);
    this.#cleanup(a);
    this.#opts.logger?.info('sign_in_ended', { reason });
    // 还在等链接时被结束：超时以外的原因（新的 start、取消、关闭）照实报，找不到链接报 no_link
    starting?.reject(signInFailed(reason === 'timeout' ? 'no_link' : reason));
    submitting?.reject(signInFailed(reason));
  }

  #cleanup(a: Attempt): void {
    for (const t of a.timers) clearTimeout(t);
    a.timers.clear();
    if (a.poll !== undefined) clearInterval(a.poll);
    a.poll = undefined;
    a.proc.stdin.destroy();
    if (this.#current === a) this.#current = undefined;
    const p = a.browser.dispose().catch(() => {});
    a.disposed = p;
    this.#disposing.add(p);
    void p.then(() => this.#disposing.delete(p));
  }
}

/** 把一个输出流按行（\n 或 \r）交给 onLine；没换行的部分最多留 MAX_PARTIAL_LINE 个字符。 */
function lines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  const decoder = new StringDecoder('utf8');
  let partial = '';
  const feed = (text: string): void => {
    const parts = (partial + text).split(/\r\n|\r|\n/);
    partial = parts.pop()!.slice(0, MAX_PARTIAL_LINE);
    for (const p of parts) onLine(p);
  };
  stream.on('data', (chunk: Buffer | string) => feed(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
  stream.on('end', () => {
    feed(decoder.end());
    if (partial.length > 0) onLine(partial);
    partial = '';
  });
  stream.on('error', () => {});
}
