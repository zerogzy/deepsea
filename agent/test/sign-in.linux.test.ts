// Claude 授权里依赖 Linux 的两件事（只在 Linux 上跑，pnpm test:vm）：
// 1. 结束授权时整个进程组都结束：claude 以独立进程组启动，结束时向整个组发信号，claude 自己起的子进程也一起结束；
//    只按 PID 和进程组结束，不按名字找进程。依据 design.md 决策 12（claude-command-process.ts 以独立进程组启动、结束时杀整个组）、
//    决策 18「场景放在哪一层」（授权进程组整组结束放 *.linux.test.ts）、tasks.md 11.1 清单第 6 项；规格 claude-sign-in
//    「授权的超时和取消」的"取消""10 分钟超时"（claude 进程被结束）。
// 2. BROWSER 脚本：放在 0700 的临时目录里，脚本本身 0700，只把第一个参数追加进同目录的文件、不经 shell 拼接参数，授权结束
//    （取消、超时、成功）后整个目录删掉。依据 design.md 决策 12（claude-sign-in-browser.ts）、tasks.md 11.1 清单第 5 项；
//    规格 claude-sign-in「开始授权」（BROWSER 指向一个只记录链接、不打开浏览器的脚本）。
//
// 做法：直接用 SignInManager，spawn 用真的 realSpawnClaudeCli，claudePath 指向测试在 deepsea-test- 临时目录里写的 sh 脚本
// （假的 claude，不启动真的 claude），BROWSER 临时目录的父目录也是 deepsea-test- 临时目录，期限用短时长。
// 假的 claude 把自己和子进程的 PID 先写临时文件再改名（测试以文件出现为信号，不读到半截）；afterEach 只按这些 PID 结束
// 测试自己起的、还活着的进程。
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { isProcessAlive, makeTempDir } from '../../packages/test-kit/src/index.ts';
import { realSpawnClaudeCli } from '../src/claude-cli.ts';
import type { SpawnClaudeCli } from '../src/claude-cli.ts';
import { SignInManager } from '../src/sign-in/sign-in-manager.ts';
import type { SignInTimeouts } from '../src/sign-in/sign-in-manager.ts';

const LINK = 'https://claude.ai/oauth/authorize?deepsea-test-query';
/** 等进程结束、目录删掉的期限。 */
const DEADLINE_MS = 1500;
/** 授权的短期限（代替 10 分钟）。 */
const SHORT_LOGIN_MS = 300;

const dirs: string[] = [];
const pidFiles: string[] = [];
const managers: SignInManager[] = [];

afterEach(async () => {
  for (const m of managers.splice(0)) await m.close();
  // 只结束测试自己起的、还活着的进程（按假 claude 写下的 PID）；0、负数会打到整个进程组，只认正常的 PID
  for (const f of pidFiles.splice(0)) {
    try {
      const pid = Number(readFileSync(f, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 1 && isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
    } catch {
      // 文件没写出来（假 claude 没跑到那一步）
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitUntil(cond: () => boolean, what: string, timeoutMs = DEADLINE_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 单引号括起来给 sh 用（路径来自 mkdtemp，不含单引号；保险起见照规则转义）。 */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** 写一个 0700 的假 claude 脚本，返回路径。body 里可以用 $W 表示工作目录。 */
function fakeClaude(work: string, body: string): string {
  const p = path.join(work, 'fake-claude');
  writeFileSync(p, `#!/bin/sh\nW=${shQuote(work)}\n${body}\n`, { mode: 0o700 });
  chmodSync(p, 0o700);
  return p;
}

/** 假 claude 里"把 PID 写进文件"的一行（先写临时文件再改名）。 */
function writePid(name: string, pidExpr: string): string {
  return `echo ${pidExpr} > "$W/${name}.tmp" && mv "$W/${name}.tmp" "$W/${name}"`;
}

function readPid(file: string): number {
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`bad pid in ${file}`);
  return pid;
}

interface Env {
  work: string;
  manager: SignInManager;
  /** 每次启动交给 claude 的 BROWSER。 */
  browsers: string[];
}

function setup(body: string, timeouts: Partial<SignInTimeouts> = {}): Env {
  const work = makeTempDir('sign-in-linux');
  dirs.push(work);
  const browserParent = makeTempDir('sign-in-browser');
  dirs.push(browserParent);
  const real = realSpawnClaudeCli(fakeClaude(work, body));
  const browsers: string[] = [];
  const spawnCli: SpawnClaudeCli = (args, options) => {
    const b = options.env.BROWSER;
    if (typeof b === 'string') browsers.push(b);
    return real(args, options);
  };
  const manager = new SignInManager({
    spawnCli,
    env: () => ({ PATH: process.env.PATH }),
    timeouts: { browserPollMs: 50, ...timeouts },
    browserParentDir: browserParent,
  });
  managers.push(manager);
  return { work, manager, browsers };
}

describe('授权进程组整组结束（决策 12，tasks 11.1 第 6 项）', () => {
  // 假 claude：起一个后台子进程，记下自己和子进程的 PID，打出授权链接，然后等子进程
  const BODY = [
    'sleep 300 &',
    writePid('child.pid', '$!'),
    writePid('self.pid', '$$'),
    `echo ${shQuote(LINK)}`,
    'wait',
  ].join('\n');

  async function startAndPids(e: Env): Promise<{ self: number; child: number }> {
    pidFiles.push(path.join(e.work, 'child.pid'), path.join(e.work, 'self.pid'));
    expect(await e.manager.start()).toEqual({ url: LINK });
    const self = readPid(path.join(e.work, 'self.pid'));
    const child = readPid(path.join(e.work, 'child.pid'));
    // 前提：两个进程此刻都活着，而且是两个不同的进程
    expect(self).not.toBe(child);
    expect(isProcessAlive(self)).toBe(true);
    expect(isProcessAlive(child)).toBe(true);
    return { self, child };
  }

  test('claude-sign-in / 授权的超时和取消 / 取消：claude 进程和它起的后台子进程都结束', async () => {
    const e = setup(BODY);
    const { self, child } = await startAndPids(e);
    expect(e.manager.cancel()).toEqual({});
    await waitUntil(() => !isProcessAlive(self), 'fake claude ended');
    await waitUntil(() => !isProcessAlive(child), 'background child ended');
  });

  test('claude-sign-in / 授权的超时和取消 / 10 分钟超时（短时长配置）：claude 进程和它起的后台子进程都结束', async () => {
    const e = setup(BODY, { loginMs: SHORT_LOGIN_MS });
    const { self, child } = await startAndPids(e);
    await waitUntil(() => !isProcessAlive(self), 'fake claude ended', SHORT_LOGIN_MS + DEADLINE_MS);
    await waitUntil(() => !isProcessAlive(child), 'background child ended');
  });

  test('claude-sign-in / 开始授权 / 再点一次开始授权：第一次的 claude 进程和它的子进程都结束', async () => {
    const e = setup(BODY);
    const first = await startAndPids(e);
    // 第二次启动会覆盖 PID 文件（改名覆盖，原子的）；假 claude 先写 PID 再打出链接，start 返回时读到的是第二次的
    const second = await startAndPids(e);
    expect(second.self).not.toBe(first.self);
    await waitUntil(() => !isProcessAlive(first.self), 'first fake claude ended');
    await waitUntil(() => !isProcessAlive(first.child), 'first background child ended');
    expect(isProcessAlive(second.self)).toBe(true);
    expect(isProcessAlive(second.child)).toBe(true);
  });

  // 第 1 轮审查 C3：claude 自己退出（成功、被拒、拿到链接后退出）时，它留下的后台子进程也要结束
  const exitingBody = (afterLink: string): string =>
    ['sleep 300 &', writePid('child.pid', '$!'), writePid('self.pid', '$$'), `echo ${shQuote(LINK)}`, afterLink].join('\n');

  test('claude-sign-in / 提交 code（补充第 1 轮审查 C3）：claude 读到 code 后以 0 退出，它留下的后台子进程也结束', async () => {
    const e = setup(exitingBody('read code\nexit 0'));
    const { self, child } = await startAndPids(e);
    expect(await e.manager.submit('deepsea-test-AbCd#EfGh')).toEqual({});
    await waitUntil(() => !isProcessAlive(self), 'fake claude exited');
    await waitUntil(() => !isProcessAlive(child), 'background child ended after success');
  });

  test('claude-sign-in / 提交 code（补充第 1 轮审查 C3）：claude 以非 0 退出（code 被拒），它留下的后台子进程也结束', async () => {
    const e = setup(exitingBody('read code\nexit 1'));
    const { self, child } = await startAndPids(e);
    const err = (await e.manager.submit('deepsea-test-AbCd#EfGh').catch((x: unknown) => x)) as { error?: { data?: { reason?: string } } };
    expect(err.error?.data?.reason).toBe('code_rejected');
    await waitUntil(() => !isProcessAlive(self), 'fake claude exited');
    await waitUntil(() => !isProcessAlive(child), 'background child ended after rejection');
  });

  test('claude-sign-in / 授权的超时和取消（补充第 1 轮审查 C3）：拿到链接后 claude 自己退出，它留下的后台子进程也结束', async () => {
    // 等测试放行（出现 go 文件）再退出，确保 start 返回、两个进程都活着之后才退出
    const e = setup(exitingBody('while [ ! -e "$W/go" ]; do sleep 0.05; done\nexit 0'));
    const { self, child } = await startAndPids(e);
    writeFileSync(path.join(e.work, 'go'), '');
    await waitUntil(() => !isProcessAlive(self), 'fake claude exited');
    await waitUntil(() => !isProcessAlive(child), 'background child ended after claude exited on its own');
  });
});

describe('BROWSER 脚本（决策 12，tasks 11.1 第 5 项）', () => {
  // 假 claude：把链接交给 $BROWSER（不打到 stdout），记下自己的 PID，然后一直等
  const BODY = [writePid('self.pid', '$$'), `"$BROWSER" ${shQuote(LINK)}`, 'exec sleep 300'].join('\n');

  test('目录和脚本都是 0700；脚本把第一个参数原样追加进同目录的文件、不经 shell 解释；取消后整个目录删掉', async () => {
    const e = setup(BODY);
    pidFiles.push(path.join(e.work, 'self.pid'));
    // 链接经 BROWSER 记下的文件交回（不是 stdout）
    expect(await e.manager.start()).toEqual({ url: LINK });
    expect(e.browsers).toHaveLength(1);
    const script = e.browsers[0]!;
    const dir = path.dirname(script);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(script).mode & 0o777).toBe(0o700);

    // 以带 shell 元字符的参数调一次：原样追加成一行，命令替换没有执行
    const arg = 'deepsea-test-arg $(touch pwned1) `touch pwned2`; touch pwned3 "x" \'y\'';
    execFileSync(script, [arg], { cwd: e.work, env: { PATH: process.env.PATH } });
    const others = readdirSync(dir).filter((n) => path.join(dir, n) !== script);
    const recorded = others.flatMap((n) => readFileSync(path.join(dir, n), 'utf8').split('\n'));
    expect(recorded).toContain(LINK);
    expect(recorded).toContain(arg);
    for (const d of [e.work, dir]) {
      expect(readdirSync(d).filter((n) => n.startsWith('pwned')), `${d} 里多出了文件`).toEqual([]);
    }

    expect(e.manager.cancel()).toEqual({});
    await waitUntil(() => !existsSync(dir), 'BROWSER dir removed after cancel');
  });

  test('超时（短时长配置）后整个目录删掉', async () => {
    const e = setup(BODY, { loginMs: SHORT_LOGIN_MS });
    pidFiles.push(path.join(e.work, 'self.pid'));
    expect(await e.manager.start()).toEqual({ url: LINK });
    const dir = path.dirname(e.browsers[0]!);
    expect(existsSync(dir)).toBe(true);
    await waitUntil(() => !existsSync(dir), 'BROWSER dir removed after the sign-in timeout', SHORT_LOGIN_MS + DEADLINE_MS);
  });

  test('授权成功（claude 读到 code 后以 0 退出）后整个目录删掉', async () => {
    const e = setup([`"$BROWSER" ${shQuote(LINK)}`, 'read code', 'exit 0'].join('\n'));
    expect(await e.manager.start()).toEqual({ url: LINK });
    const dir = path.dirname(e.browsers[0]!);
    expect(existsSync(dir)).toBe(true);
    expect(await e.manager.submit('deepsea-test-AbCd#EfGh')).toEqual({});
    await waitUntil(() => !existsSync(dir), 'BROWSER dir removed after success');
  });
});
