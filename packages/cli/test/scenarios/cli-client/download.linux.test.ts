// 场景测试（Linux 专有）：cli-client / 下载文件 / 查不了本地目标
// 依据：design.md 决策 14（连接前查本地目标时，lstat 的错误不是 ENOENT（如 ENOTDIR、EACCES）的，打印
// "deepsea: cannot write local file"，以 1 退出，不连接）。审查意见 F-cli-5。
// Linux 专有：本地路径的上一级是普通文件时，Linux 的 lstat 得到 ENOTDIR；Windows 上得到的是 ENOENT（实测），
// 构造不出这个前提。由 pnpm test:vm 在开发 VM 里跑。
import { existsSync, lstatSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { names, remotePath, workDir } from './fs-helpers.ts';
import { Cleanups, runCli, setup } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 下载文件 / 查不了本地目标（审查意见 F-cli-5）', () => {
  test('F-cli-5：本地路径的上一级是普通文件（lstat 得到 ENOTDIR），退出码 1，提示 cannot write local file，没有连接', async () => {
    const remote = workDir('cli-down-remote');
    const local = workDir('cli-down-local');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });
    const file = path.join(local, 'plain');
    writeFileSync(file, 'x');
    const target = path.join(file, 'x');
    // 前提：lstat 本地目标得到 ENOTDIR
    let code: string | undefined;
    try {
      lstatSync(target);
    } catch (err) {
      code = (err as NodeJS.ErrnoException).code;
    }
    expect(code).toBe('ENOTDIR');
    // 远端文件不存在：如果 CLI 连了管理端去下载，会得到 FS_FAILED (not_found)
    const src = path.join(remote, 'a.txt');
    expect(existsSync(src)).toBe(false);

    const cli = runCli(['download', ...connArgs, remotePath(src), target], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: cannot write local file');
    expect(cli.stderr).not.toContain('FS_FAILED');
    expect(names(local)).toEqual(['plain']);
  }, 20_000);
});
