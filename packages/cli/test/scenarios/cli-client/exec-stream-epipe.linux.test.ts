// 场景测试（Linux 专有）：cli-client / 流式执行命令 / 远端已经结束后本地标准输出才被关掉（审查意见 F2-client-2）
// 依据：design.md 决策 14 的 exec --stream（本地的标准输出或标准错误被关掉（例如接了 | head，写入得到 EPIPE）时，
// 不再往本地写，取消流（远端已经结束的不用取消），等终止帧（最多 5 秒）后以 1 退出，不打印堆栈）、决策 3（额度窗口）。
// Linux 专有：Windows 上这条路径表现不出挂住（CLI 一开始就把退出码设成 1，事件循环空了就静默以 1 退出），
// 分不出修改前后；Linux 上修改前的 CLI 会一直不退出。由 pnpm test:vm 在开发 VM 里跑。
// 「远端命令还在跑时本地输出被关掉」（审查意见 F-cli-6）在 exec-stream.int.test.ts。
//
// 远端一下子输出约 400000 字节（小于一个额度窗口 512 KiB，中转端不必等额度就把数据和 END 全发出来）后立即退出。
// 测试读到第一块后暂停读，让 CLI 的输出积在管道里；等远端命令写完标记文件（命令已经结束）再关掉读的一端，
// 之后 CLI 再写得到 EPIPE。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { remotePath, workDir } from './fs-helpers.ts';
import { Cleanups, runCli, setup, sleep } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 流式执行命令 / 本地标准输出被关掉（审查意见 F2-client-2）', () => {
  test('F2-client-2：远端命令输出约 400000 字节后立即退出，本地读到第一块后关掉读的一端，CLI 在 15 秒内以 1 退出，没有 Node 的堆栈', async () => {
    const dir = workDir('cli-stream');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: dir });
    const doneMark = path.join(dir, 'done');
    const TOTAL = 400_000;

    const cli = runCli(
      [
        'exec',
        '--stream',
        ...connArgs,
        '--',
        `head -c ${TOTAL} /dev/zero | tr '\\0' x; : > '${remotePath(doneMark)}'`,
      ],
      env,
      cleanups,
    );
    await cli.waitStdout((s) => s.length > 0, 15_000, 'first stdout chunk');
    // 暂停读：CLI 后面的输出积在管道和它自己的写队列里
    cli.child.stdout!.pause();
    // 等远端命令结束（标记文件在输出全部写出之后才建）
    const deadline = Date.now() + 10_000;
    while (!existsSync(doneMark)) {
      if (Date.now() > deadline) throw new Error(`remote command did not finish\n${cli.describe()}`);
      await sleep(20);
    }
    // 给 END 一点时间到达 CLI
    await sleep(500);

    // 前提：远端命令已经结束，CLI 还在运行，读到的远不到全部输出
    expect(existsSync(doneMark)).toBe(true);
    expect(cli.running, cli.describe()).toBe(true);
    expect(cli.stdout).toMatch(/^x+$/);
    expect(cli.stdout.length).toBeLessThan(TOTAL / 2);
    cli.child.stdout!.destroy();

    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderr).not.toContain('Error:');
    expect(cli.stderrLines().filter((l) => /^\s*at /.test(l))).toEqual([]);
  }, 40_000);
});
