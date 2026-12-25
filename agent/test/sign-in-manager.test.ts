// SignInManager 的单元测试（p2-manager design.md 决策 12；tasks 11.5）：用自己写的假进程，测场景测试不容易造出来的分支：
// 从 BROWSER 记下的行里拿链接、提交时 code 不合格或上一次还在等、行被拆成几块送来、进程在拿到链接前退出、
// 各种结束方式之后临时目录都删掉、日志里没有链接和 code。
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test } from 'vitest';
import { SignInManager } from '../src/sign-in/sign-in-manager.ts';
import type { SignInTimeouts } from '../src/sign-in/sign-in-manager.ts';
import type { CliProcess, SpawnClaudeCli } from '../src/claude-cli.ts';
import type { AgentLogger } from '../src/connection.ts';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';

const LINK = 'https://claude.ai/oauth/authorize?deepsea-test-query-secret';
const CODE = 'AbCdEfGhIj#KlMnOpQrSt';

class FakeProc extends EventEmitter implements CliProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly written: string[] = [];
  killedWith: NodeJS.Signals | undefined;
  exited = false;
  constructor() {
    super();
    this.stdin.on('data', (c: Buffer) => this.written.push(c.toString('utf8')));
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exited) return false;
    this.killedWith = signal;
    this.exit(null, signal);
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit('exit', code, signal));
  }
}

interface Harness {
  mgr: SignInManager;
  procs: FakeProc[];
  envs: Array<Record<string, string | undefined>>;
  logs: string[];
  parent: string;
}

let current: Harness | undefined;
afterEach(async () => {
  await current?.mgr.close();
  current = undefined;
});

function harness(timeouts: Partial<SignInTimeouts> = {}): Harness {
  const procs: FakeProc[] = [];
  const envs: Array<Record<string, string | undefined>> = [];
  const logs: string[] = [];
  const log = (level: string) => (event: string, fields?: Record<string, unknown>) => logs.push(JSON.stringify({ level, event, fields }));
  const logger: AgentLogger = { info: log('info'), warn: log('warn'), error: log('error') };
  const spawnCli: SpawnClaudeCli = (_args, opts) => {
    const p = new FakeProc();
    procs.push(p);
    envs.push(opts.env);
    return p;
  };
  const parent = makeTempDir('sign-in-unit');
  const mgr = new SignInManager({ spawnCli, env: () => ({ DEEPSEA_TEST: '1' }), timeouts: { browserPollMs: 10, ...timeouts }, browserParentDir: parent, logger });
  current = { mgr, procs, envs, logs, parent };
  return current;
}

/** 等到条件成立（最多 1 秒，本层的期限）。 */
async function until(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 1000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met within 1000 ms');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const reasonOf = (err: unknown): unknown => (err as { error?: { data?: { reason?: unknown } } }).error?.data?.reason;
const codeOf = (err: unknown): unknown => (err as { error?: { code?: unknown } }).error?.code;

describe('拿到链接', () => {
  test('链接从 BROWSER 记下的行里来：env 里的 BROWSER 在临时目录里，往同目录的 links 写一行就交出', async () => {
    const h = harness();
    const started = h.mgr.start();
    await until(() => h.procs.length === 1);
    const browser = h.envs[0]!.BROWSER!;
    expect(h.envs[0]!.DEEPSEA_TEST).toBe('1');
    expect(path.dirname(path.dirname(browser))).toBe(h.parent);
    writeFileSync(path.join(path.dirname(browser), 'links'), `http://localhost:1/cb\n${LINK}\n`);
    await expect(started).resolves.toEqual({ url: LINK });
    expect(h.logs.join('\n')).toContain('"source":"browser"');
  });

  test('stdout 的一行被拆成几块、用 \\r 结尾也照样识别', async () => {
    const h = harness();
    const started = h.mgr.start();
    await until(() => h.procs.length === 1);
    const p = h.procs[0]!;
    p.stdout.write('If the browser didn\'t open, visit:\r\nhttps://claude.ai/oauth/auth');
    p.stdout.write('orize?deepsea-test-query-secret\r');
    await expect(started).resolves.toEqual({ url: LINK });
  });

  test('拿到链接之前进程退出了：no_link，临时目录删掉', async () => {
    const h = harness();
    const started = h.mgr.start();
    await until(() => h.procs.length === 1);
    h.procs[0]!.exit(1);
    const err = await started.catch((e: unknown) => e);
    expect(codeOf(err)).toBe('SIGN_IN_FAILED');
    expect(reasonOf(err)).toBe('no_link');
    await until(() => readdirSync(h.parent).filter((n) => n.startsWith('deepsea-sign-in-')).length === 0);
  });
});

async function linked(h: Harness): Promise<FakeProc> {
  const started = h.mgr.start();
  await until(() => h.procs.length === h.procs.filter((p) => p.exited).length + 1);
  const p = h.procs.at(-1)!;
  p.stdout.write(`${LINK}\n`);
  await started;
  return p;
}

describe('提交', () => {
  test('code 不合格：BAD_REQUEST，没有写进 stdin', async () => {
    const h = harness();
    const p = await linked(h);
    for (const bad of ['', 'a\nb', 'a b', 'a\x1bb', 'x'.repeat(4097)]) {
      const err = await h.mgr.submit(bad).catch((e: unknown) => e);
      expect(codeOf(err), JSON.stringify(bad)).toBe('BAD_REQUEST');
    }
    await new Promise((r) => setImmediate(r));
    expect(p.written).toEqual([]);
  });

  test('上一次提交还在等时再提交：BAD_REQUEST，只写进一行', async () => {
    const h = harness();
    const p = await linked(h);
    const first = h.mgr.submit(CODE);
    const err = await h.mgr.submit(CODE).catch((e: unknown) => e);
    expect(codeOf(err)).toBe('BAD_REQUEST');
    await until(() => p.written.join('') === `${CODE}\n`);
    p.exit(0);
    await expect(first).resolves.toEqual({});
  });

  test('还没拿到链接时提交：not_started', async () => {
    const h = harness();
    void h.mgr.start().catch(() => {});
    await until(() => h.procs.length === 1);
    const err = await h.mgr.submit(CODE).catch((e: unknown) => e);
    expect(reasonOf(err)).toBe('not_started');
  });

  test('提示 code 不完整后再提交：照常写进 stdin，以退出码 0 结束就成功', async () => {
    const h = harness();
    const p = await linked(h);
    const first = h.mgr.submit('deepsea-test-incomplete');
    await until(() => p.written.length === 1);
    p.stderr.write("That doesn't look like the full code.\n");
    expect(reasonOf(await first.catch((e: unknown) => e))).toBe('incomplete_code');
    expect(p.exited).toBe(false);
    const second = h.mgr.submit(CODE);
    await until(() => p.written.length === 2);
    p.exit(0);
    await expect(second).resolves.toEqual({});
    expect(p.written).toEqual(['deepsea-test-incomplete\n', `${CODE}\n`]);
  });

  test('提交后 submitMs 内没有结果：结束进程，timeout；之后提交 not_started', async () => {
    const h = harness({ submitMs: 50 });
    const p = await linked(h);
    expect(reasonOf(await h.mgr.submit(CODE).catch((e: unknown) => e))).toBe('timeout');
    expect(p.killedWith).toBe('SIGKILL');
    expect(reasonOf(await h.mgr.submit(CODE).catch((e: unknown) => e))).toBe('not_started');
  });

  test('拿到链接后进程自己退出了：之后提交 not_started', async () => {
    const h = harness();
    const p = await linked(h);
    p.exit(1);
    await until(() => readdirSync(h.parent).filter((n) => n.startsWith('deepsea-sign-in-')).length === 0);
    expect(reasonOf(await h.mgr.submit(CODE).catch((e: unknown) => e))).toBe('not_started');
  });
});

describe('结束', () => {
  test('提交在等时取消：提交以 cancelled 失败，进程被结束，临时目录删掉', async () => {
    const h = harness();
    const p = await linked(h);
    const pending = h.mgr.submit(CODE);
    const dir = path.dirname(h.envs[0]!.BROWSER!);
    expect(existsSync(dir)).toBe(true);
    expect(h.mgr.cancel()).toEqual({});
    expect(reasonOf(await pending.catch((e: unknown) => e))).toBe('cancelled');
    expect(p.killedWith).toBe('SIGKILL');
    await until(() => !existsSync(dir));
  });

  test('等链接时又开始一次：前一次以 cancelled 失败、进程被结束，后一次照常', async () => {
    const h = harness();
    const first = h.mgr.start();
    await until(() => h.procs.length === 1);
    const second = h.mgr.start();
    expect(reasonOf(await first.catch((e: unknown) => e))).toBe('cancelled');
    expect(h.procs[0]!.killedWith).toBe('SIGKILL');
    await until(() => h.procs.length === 2);
    h.procs[1]!.stdout.write(`${LINK}\n`);
    await expect(second).resolves.toEqual({ url: LINK });
  });

  // 第 1 轮审查 C4：start 准备临时目录期间（还没起进程）又来了 start 或 cancel
  test('连着两次 start（第一次还在准备临时目录）：第一次以 cancelled 失败、不起进程，第二次照常', async () => {
    const h = harness();
    const first = h.mgr.start();
    const second = h.mgr.start();
    expect(reasonOf(await first.catch((e: unknown) => e))).toBe('cancelled');
    await until(() => h.procs.length === 1);
    h.procs[0]!.stdout.write(`${LINK}\n`);
    await expect(second).resolves.toEqual({ url: LINK });
    expect(h.procs).toHaveLength(1);
    // 只剩第二次的临时目录
    expect(readdirSync(h.parent).filter((n) => n.startsWith('deepsea-sign-in-'))).toEqual([path.basename(path.dirname(h.envs[0]!.BROWSER!))]);
  });

  test('start 还在准备临时目录时 cancel：start 以 cancelled 失败，不起进程，临时目录删掉', async () => {
    const h = harness();
    const started = h.mgr.start();
    expect(h.mgr.cancel()).toEqual({});
    expect(reasonOf(await started.catch((e: unknown) => e))).toBe('cancelled');
    expect(h.procs).toHaveLength(0);
    expect(readdirSync(h.parent).filter((n) => n.startsWith('deepsea-sign-in-'))).toEqual([]);
  });

  test('start、cancel、start 连着来：前一次 cancelled，最后一次照常', async () => {
    const h = harness();
    const first = h.mgr.start();
    h.mgr.cancel();
    const second = h.mgr.start();
    expect(reasonOf(await first.catch((e: unknown) => e))).toBe('cancelled');
    await until(() => h.procs.length === 1);
    h.procs[0]!.stdout.write(`${LINK}\n`);
    await expect(second).resolves.toEqual({ url: LINK });
    expect(h.procs).toHaveLength(1);
  });

  test('close：结束进程、等临时目录删完；之后 start 回 cancelled', async () => {
    const h = harness();
    const p = await linked(h);
    await h.mgr.close();
    expect(p.killedWith).toBe('SIGKILL');
    expect(readdirSync(h.parent).filter((n) => n.startsWith('deepsea-sign-in-'))).toEqual([]);
    expect(reasonOf(await h.mgr.start().catch((e: unknown) => e))).toBe('cancelled');
  });

  test('loginMs 比 linkMs 短、还在等链接时到期：start 回 no_link', async () => {
    const h = harness({ loginMs: 30, linkMs: 1000 });
    expect(reasonOf(await h.mgr.start().catch((e: unknown) => e))).toBe('no_link');
  });
});

test('日志里没有链接和 code', async () => {
  const h = harness();
  const p = await linked(h);
  const s = h.mgr.submit(CODE);
  await until(() => p.written.length === 1);
  p.exit(0);
  await s;
  const all = h.logs.join('\n');
  expect(all).toContain('sign_in_succeeded');
  expect(all).not.toContain('deepsea-test-query-secret');
  expect(all).not.toContain(CODE);
});
