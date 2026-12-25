// 场景测试：cli-client / 流式执行命令
// 依据：specs/cli-client/spec.md「流式执行命令」；design.md 决策 14（deepsea exec --stream [连接选项] -- <命令...>；远端输出原样
// 写到本地的标准输出和标准错误；退出码规则和 exec 相同）、决策 5、11。
// 测试中转端的 shell 是 test-kit 的 testShell()（宿主机上是 Git Bash，Linux 上是 /bin/bash）。
// 「按 Ctrl+C」在 exec-stream.linux.test.ts：要向 CLI 发真实的 SIGINT，并按 PID 查远端的 sleep。
//
// 「边执行边输出」要知道远端命令是什么时候开始的：命令前面加一句 ": > <标记文件>"（只建一个空文件，不产生输出），
// 标记文件的修改时间就是命令开始的时间；CLI 的标准输出出现 a 的时刻和它比。
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { remotePath, workDir } from './fs-helpers.ts';
import { Cleanups, runCli, setup, sleep } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 流式执行命令 / 边执行边输出', () => {
  test('cli-client / 流式执行命令 / 边执行边输出：echo a; sleep 3; echo b，命令开始后 2 秒内标准输出已有 a，最后为 a\\nb\\n，退出码 0', async () => {
    const dir = workDir('cli-stream');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: dir });
    const startMark = path.join(dir, 'started');

    const cli = runCli(
      ['exec', '--stream', ...connArgs, '--', `: > '${remotePath(startMark)}'; echo a; sleep 3; echo b`],
      env,
      cleanups,
    );
    await cli.waitStdout((s) => s.includes('a'), 15_000, 'stdout a');
    const seenA = Date.now();
    // 这时命令还没结束：b 还没出来，CLI 还在运行
    expect(cli.stdout).toBe('a\n');
    expect(cli.running).toBe(true);

    const started = statSync(startMark).mtimeMs;
    expect(seenA - started).toBeLessThanOrEqual(2000);

    const exit = await cli.waitExit(15_000);
    expect(exit.code, cli.describe()).toBe(0);
    expect(cli.stdout).toBe('a\nb\n');
  }, 30_000);
});

describe('cli-client / 流式执行命令 / 退出码和标准错误', () => {
  test('cli-client / 流式执行命令 / 退出码和标准错误：echo oops >&2; exit 3，本地标准错误有 oops，退出码 3', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });

    const cli = runCli(['exec', '--stream', ...connArgs, '--', 'echo oops >&2; exit 3'], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(3);
    expect(cli.stderr).toContain('oops\n');
    expect(cli.stdout).toBe('');
  }, 20_000);
});

describe('cli-client / 流式执行命令 / 本地标准输出被关掉（审查意见 F-cli-6）', () => {
  // 例如 deepsea exec --stream -- ... | head -1：读的一端关掉后，CLI 写标准输出得到 EPIPE。
  // 期望：CLI 不抛出未处理的异常（不打印 Node 的堆栈），以 1 退出，取消流，远端命令被结束。
  // 远端命令是带次数上限的循环，每次把计数写进文件；CLI 退出后计数不再增长、停在上限之前，说明远端命令被结束了。
  // 宿主机上能做：关掉管道读的一端后 Windows 上写入同样得到 EPIPE；循环在 bash 自身里跑，bash 被结束循环就停。
  test('F-cli-6：标准输出读到第一块后关掉读的一端，CLI 在 15 秒内以 1 退出，没有 Node 的堆栈，远端循环在上限之前停下', async () => {
    const dir = workDir('cli-stream');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: dir });
    const countFile = path.join(dir, 'count');
    const LIMIT = 600;
    const readCount = async (): Promise<number> => {
      // 循环用 > 重写文件，可能读到刚清空的文件，读到空的稍等再读
      for (let i = 0; i < 50; i++) {
        const text = readFileSync(countFile, 'utf8').trim();
        if (text !== '') return Number(text);
        await sleep(10);
      }
      throw new Error('count file stays empty');
    };

    const cli = runCli(
      [
        'exec',
        '--stream',
        ...connArgs,
        '--',
        `i=0; while [ $i -lt ${LIMIT} ]; do i=$((i+1)); echo "line $i"; echo $i > '${remotePath(countFile)}'; sleep 0.05; done`,
      ],
      env,
      cleanups,
    );
    await cli.waitStdout((s) => s.length > 0, 15_000, 'first stdout chunk');
    // 前提：远端循环在跑，远没到上限
    expect(cli.stdout.startsWith('line 1\n')).toBe(true);
    expect(cli.running).toBe(true);
    cli.child.stdout!.destroy();

    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderr).not.toContain('Error:');
    expect(cli.stderrLines().filter((l) => /^\s*at /.test(l))).toEqual([]);
    // 远端命令被结束：计数不再增长，停在上限之前
    await sleep(500);
    const first = await readCount();
    await sleep(1500);
    const second = await readCount();
    expect(second).toBe(first);
    expect(first).toBeLessThan(LIMIT);
  }, 40_000);
});
