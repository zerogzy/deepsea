// 场景测试：cli-client / 执行命令
// 依据：specs/cli-client/spec.md、specs/agent-exec/spec.md；design.md 决策 10；
// 接口 packages/cli/src/main.ts 文件头（exec [连接选项] -- <命令和参数...>，参数用空格连接成一条命令；
// 远端标准输出、标准错误原样写到本地；以远端退出码退出）。
// 测试中转端的 exec 用 test-kit 的 testShell()（宿主机上是 Git Bash，Linux 上是 /bin/bash），
// 期望输出就在本机用同一个 shell 跑同一条命令得到。
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, testShell } from '../../../../test-kit/src/index.ts';
import { Cleanups, cliEnv, runCli, setup } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 执行命令 / 执行一条命令', () => {
  test('执行 uname -a：本地打印远端的输出，退出码为 0', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });
    const sh = testShell();
    const expected = execFileSync(sh.path, [...sh.args, 'uname -a'], { encoding: 'utf8' });
    expect(expected.trim()).not.toBe('');

    const cli = runCli(['exec', ...connArgs, '--', 'uname', '-a'], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code).toBe(0);
    expect(cli.stdout).toBe(expected);
  }, 20_000);

  test('远端标准输出和标准错误分别打印到本地的标准输出和标准错误', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });

    // 参数用空格连接成一条命令："echo deepsea-out ; echo deepsea-err >&2"
    const cli = runCli(['exec', ...connArgs, '--', 'echo', 'deepsea-out', ';', 'echo', 'deepsea-err', '>&2'], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code).toBe(0);
    expect(cli.stdout).toBe('deepsea-out\n');
    expect(cli.stderr).toContain('deepsea-err\n');
    expect(cli.stdout).not.toContain('deepsea-err');
  }, 20_000);

  test('地址、CA 由环境变量 DEEPSEA_URL、DEEPSEA_CA 给出也能执行', async () => {
    const { gw, caFile, token } = await setup(cleanups, { claude: loadRecording('single') });
    const cli = runCli(['exec', '--', 'echo', 'via-env'], cliEnv({ DEEPSEA_URL: `${gw.url}/client`, DEEPSEA_CA: caFile, DEEPSEA_TOKEN: token }), cleanups);
    const exit = await cli.waitExit(15_000);
    expect(exit.code).toBe(0);
    expect(cli.stdout).toBe('via-env\n');
  }, 20_000);
});

describe('cli-client / 执行命令 / 远端命令失败', () => {
  test('远端命令以退出码 3 结束：客户端退出码为 3', async () => {
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });

    const cli = runCli(['exec', ...connArgs, '--', 'echo', 'before-exit', ';', 'exit', '3'], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code).toBe(3);
    // 失败之前的输出照样打印
    expect(cli.stdout).toBe('before-exit\n');
  }, 20_000);
});
