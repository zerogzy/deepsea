// claude 命令行和 agent.logout 的单元测试（p2-manager design.md 决策 15，任务 9.5）。
// "claude" 用 node 本身代替（claudePath 设成 process.execPath），只结束自己启动的进程。
import { describe, expect, test } from 'vitest';
import { createCliReplay, loadCliRecording, parseRecording } from '../../packages/test-kit/src/replay.ts';
import { CLI_OUTPUT_MAX_BYTES, realSpawnClaudeCli, runClaudeCli } from '../src/claude-cli.ts';
import type { CliProcess } from '../src/claude-cli.ts';
import { RpcFailure } from '../src/connection.ts';
import { createMgrHandlers } from '../src/mgr-methods.ts';

const node = realSpawnClaudeCli(process.execPath);
const env = { ...process.env };
/**
 * 这一组每个用例都真的启动一次 node：Windows 宿主机上一次 node 冷启动实测 1.7 到 3.6 秒（带完整环境变量），
 * vitest 默认的 5 秒放不下。期限按"一次启动加余量"定，不是为了让失败的用例通过。
 */
const SPAWN_TEST_MS = 20_000;

describe('runClaudeCli', { timeout: SPAWN_TEST_MS }, () => {
  test('以参数数组启动、不经 shell：shell 元字符原样到进程的 argv', async () => {
    const tricky = ['$(echo hacked)', '; echo injected', '`id`', '"quoted" & more', '|', '%PATH%'];
    const r = await runClaudeCli(node, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky], { timeoutMs: 10_000, env });
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(JSON.parse(r.stdout)).toEqual(tricky);
  });

  test('stdin 写入后关上；环境变量按传入的', async () => {
    const r = await runClaudeCli(
      node,
      ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(s+"|"+process.env.DEEPSEA_TEST_CLI);process.stderr.write("err");process.exit(3)})'],
      { stdin: 'hello\n', timeoutMs: 10_000, env: { ...env, DEEPSEA_TEST_CLI: 'x1' } },
    );
    expect(r).toEqual({ code: 3, stdout: 'hello\n|x1', stderr: 'err', timedOut: false });
  });

  test('超时：结束进程，报 timedOut、code 为 null', async () => {
    let proc: CliProcess | undefined;
    const r = await runClaudeCli(node, ['-e', 'setInterval(()=>{},1000)'], { timeoutMs: 300, env, onSpawn: (p) => (proc = p) });
    expect(r.timedOut).toBe(true);
    expect(r.code).toBeNull();
    expect(proc).toBeDefined();
    expect((proc as unknown as { killed: boolean }).killed).toBe(true);
  });

  test('命令不存在：code 为 null，不抛错', async () => {
    const missing = realSpawnClaudeCli(`${process.execPath}-deepsea-test-missing`);
    const r = await runClaudeCli(missing, ['--version'], { timeoutMs: 10_000, env });
    expect(r).toEqual({ code: null, stdout: '', stderr: '', timedOut: false });
  });

  test('输出最多留 CLI_OUTPUT_MAX_BYTES', async () => {
    const r = await runClaudeCli(node, ['-e', `process.stdout.write("a".repeat(${CLI_OUTPUT_MAX_BYTES + 5000}))`], { timeoutMs: 10_000, env });
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBe(CLI_OUTPUT_MAX_BYTES);
  });
});

describe('agent.logout', () => {
  test('claude auth logout 退出码 0：回 {}，参数是 ["auth","logout"]，环境变量按 deps.env', async () => {
    const cli = createCliReplay([loadCliRecording('auth-logout')]);
    const h = createMgrHandlers({ spawnCli: cli.spawn, env: () => ({ DEEPSEA_TEST_ENV: 'y' }) });
    await expect(Promise.resolve(h['agent.logout']!({}, { cid: 'mgr' }))).resolves.toEqual({});
    expect(cli.spawns.map((s) => s.args)).toEqual([['auth', 'logout']]);
    expect(cli.spawns[0]!.env).toEqual({ DEEPSEA_TEST_ENV: 'y' });
    expect(cli.errors).toEqual([]);
  });

  test('退出码非 0：EXEC_FAILED，message 固定，不带命令行的输出', async () => {
    const text = [
      JSON.stringify({ kind: 'meta', format: 1, args: ['auth', 'logout'] }),
      JSON.stringify({ t: 1, dir: 'out', line: 'deepsea_secret_output' }),
      JSON.stringify({ t: 2, kind: 'exit', code: 1, signal: null }),
    ].join('\n');
    const cli = createCliReplay([parseRecording(text, 'logout-fails')]);
    const h = createMgrHandlers({ spawnCli: cli.spawn, env: () => ({}) });
    const err = await Promise.resolve(h['agent.logout']!({}, { cid: 'mgr' })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RpcFailure);
    expect((err as RpcFailure).error.code).toBe('EXEC_FAILED');
    expect(JSON.stringify((err as RpcFailure).error)).not.toContain('deepsea_secret_output');
  });

  test('启动的进程交给 track', async () => {
    const cli = createCliReplay([loadCliRecording('auth-logout')]);
    const tracked: CliProcess[] = [];
    const h = createMgrHandlers({ spawnCli: cli.spawn, env: () => ({}), track: (p) => tracked.push(p) });
    await h['agent.logout']!({}, { cid: 'mgr' });
    expect(tracked).toHaveLength(1);
  });
});
