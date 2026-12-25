// claude 命令行的回放（p2-manager design.md 决策 18「claude 命令行的回放」、任务 2.4）：按参数选录制、
// 等到录制里的输入才放出后面的输出、自己退出或等到被结束、记下启动时的环境变量。
import { describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording, withFaults } from '../src/replay.ts';
import type { ReplayProcess } from '../src/replay.ts';

function collect(proc: ReplayProcess): { out: string[]; err: string[]; exited: Promise<{ code: number | null; signal: string | null }> } {
  const out: string[] = [];
  const err: string[] = [];
  let outBuf = '';
  let errBuf = '';
  proc.stdout.on('data', (c: Buffer) => {
    outBuf += c.toString('utf8');
    const parts = outBuf.split('\n');
    outBuf = parts.pop()!;
    out.push(...parts);
  });
  proc.stderr.on('data', (c: Buffer) => {
    errBuf += c.toString('utf8');
    const parts = errBuf.split('\n');
    errBuf = parts.pop()!;
    err.push(...parts);
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    proc.once('exit', (code: number | null, signal: string | null) => resolve({ code, signal })),
  );
  return { out, err, exited };
}

/** 让回放把能吐的都吐完：几轮事件循环。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

describe('createCliReplay', () => {
  test('按 auth login --claudeai 选中 auth-login-rejected：写入一行 code 后才放出后面的输出，以录制里的退出码 1 结束', async () => {
    const replay = createCliReplay([loadCliRecording('auth-status'), loadCliRecording('auth-login-rejected')]);
    const proc = replay.spawn(['auth', 'login', '--claudeai'], { env: { BROWSER: '/tmp/deepsea-test-browser.sh' } });
    const { out, err, exited } = collect(proc);
    await settle();
    expect(out.at(-1)).toBe('https://claude.ai/oauth/authorize?moor-test-query');
    expect(err).toEqual([]);
    expect(proc.exitCode).toBeNull();

    proc.stdin.write('deepsea-test-AbCd#EfGh\n');
    expect(await exited).toEqual({ code: 1, signal: null });
    expect(err.join('\n')).toContain("Couldn't log in");
    expect(out.at(-1)).toBe('Paste code here if prompted > ');
    expect(proc.inputs).toEqual(['deepsea-test-AbCd#EfGh']);
    expect(proc.errors).toEqual([]);
    expect(replay.errors).toEqual([]);
  });

  test('env 里能读到启动时传入的 BROWSER', () => {
    const replay = createCliReplay([loadCliRecording('auth-login-rejected')]);
    replay.spawn(['auth', 'login', '--claudeai'], { env: { BROWSER: '/tmp/deepsea-test-browser.sh', ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    expect(replay.spawns).toHaveLength(1);
    expect(replay.spawns[0]!.env?.BROWSER).toBe('/tmp/deepsea-test-browser.sh');
    expect(replay.spawns[0]!.env?.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(replay.spawns[0]!.args).toEqual(['auth', 'login', '--claudeai']);
  });

  test('没有输入的录制：吐完输出后不等 stdin 关上，自己按录制的退出码退出', async () => {
    const replay = createCliReplay([loadCliRecording('auth-status-logged-out')]);
    const proc = replay.spawn(['auth', 'status', '--json']);
    const { out, exited } = collect(proc);
    expect(await exited).toEqual({ code: 1, signal: null });
    expect((JSON.parse(out.join('\n')) as { loggedIn: boolean }).loggedIn).toBe(false);
  });

  test('录制时被录制脚本结束的（killed）：吐完输出后一直等，被 kill 时才退出', async () => {
    const replay = createCliReplay([loadCliRecording('auth-login-incomplete')]);
    const proc = replay.spawn(['auth', 'login', '--claudeai']);
    const { err, exited } = collect(proc);
    await settle();
    proc.stdin.write('deepsea-test-incomplete\n');
    await settle();
    expect(err.join('\n')).toMatch(/doesn't look like the full code/);
    expect(proc.exitCode).toBeNull();
    expect(proc.signalCode).toBeNull();
    proc.kill('SIGTERM');
    expect(await exited).toEqual({ code: null, signal: 'SIGTERM' });
  });

  test('auth-logout-hang 一直不结束，直到被 kill', async () => {
    const replay = createCliReplay([loadCliRecording('auth-logout-hang')]);
    const proc = replay.spawn(['auth', 'logout']);
    const { exited } = collect(proc);
    await settle();
    expect(proc.exitCode).toBeNull();
    proc.kill('SIGKILL');
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
  });

  test('killed 的录制 stdin 关上也不退出，只等 kill（中转端跑 auth logout 时马上关 stdin）', async () => {
    const replay = createCliReplay([loadCliRecording('auth-logout-hang')]);
    const proc = replay.spawn(['auth', 'logout']);
    const { exited } = collect(proc);
    proc.stdin.end();
    await settle();
    expect(proc.exitCode).toBeNull();
    expect(proc.signalCode).toBeNull();
    proc.kill('SIGKILL');
    expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
  });

  test('对照：不是 killed 的录制，stdin 关上时按录制的退出码退出', async () => {
    const replay = createCliReplay([loadCliRecording('auth-logout')]);
    const proc = replay.spawn(['auth', 'logout']);
    const { exited } = collect(proc);
    proc.stdin.end();
    expect(await exited).toEqual({ code: 0, signal: null });
  });

  test('hold 住的输出由测试放行后才吐出、才退出', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const script = withFaults(loadCliRecording('mcp-list-vm'), [{ kind: 'hold', beforeLine: 2, until }]);
    const proc = createCliReplay([script]).spawn(['mcp', 'list']);
    const { out, exited } = collect(proc);
    await settle();
    expect(out).toEqual([]);
    expect(proc.exitCode).toBeNull();
    release();
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(out.some((l) => l.startsWith('claude.ai Moor Test Docs:'))).toBe(true);
  });

  test('参数对不上任何录制：记错误，假进程以 1 退出', async () => {
    const replay = createCliReplay([loadCliRecording('auth-status')]);
    const proc = replay.spawn(['auth', 'status']);
    const { exited } = collect(proc);
    expect((await exited).code).toBe(1);
    expect(replay.errors).toEqual(['no recording for claude auth status']);
  });

  test('同一份录制可以被选中多次，每次从头回放', async () => {
    const replay = createCliReplay([loadCliRecording('auth-logout')]);
    for (let i = 0; i < 2; i++) {
      const proc = replay.spawn(['auth', 'logout']);
      const { out, exited } = collect(proc);
      expect(await exited).toEqual({ code: 0, signal: null });
      expect(out).toEqual(['Successfully logged out from your Anthropic account.']);
    }
  });
});
