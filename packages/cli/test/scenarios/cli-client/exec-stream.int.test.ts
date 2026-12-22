// 场景测试：cli-client / 流式执行命令
// 依据：specs/cli-client/spec.md「流式执行命令」；design.md 决策 14（moor exec --stream [连接选项] -- <命令...>；远端输出原样
// 写到本地的标准输出和标准错误；退出码规则和 exec 相同）、决策 5、11。
// 测试中转端的 shell 是 test-kit 的 testShell()（宿主机上是 Git Bash，Linux 上是 /bin/bash）。
// 「按 Ctrl+C」在 exec-stream.linux.test.ts：要向 CLI 发真实的 SIGINT，并按 PID 查远端的 sleep。
//
// 「边执行边输出」要知道远端命令是什么时候开始的：命令前面加一句 ": > <标记文件>"（只建一个空文件，不产生输出），
// 标记文件的修改时间就是命令开始的时间；CLI 的标准输出出现 a 的时刻和它比。
import { statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { remotePath, workDir } from './fs-helpers.ts';
import { Cleanups, runCli, setup } from './helpers.ts';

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
