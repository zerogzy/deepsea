// 场景测试：cli-client / 上传文件
// 依据：specs/cli-client/spec.md「上传文件」；design.md 决策 14（deepsea upload [--overwrite] [连接选项] <本地文件> <远端路径>；
// 本地文件读不出来时打印 "deepsea: cannot read local file"，以 1 退出；成功时不输出；FS 错误打印 "deepsea: FS_FAILED (<reason>)"）、
// 决策 6（上传先写临时文件再放到目标）、决策 11。
// 测试中转端跑在测试进程里，远端文件放在测试自己的临时目录，见 fs-helpers.ts。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { MiB, names, remotePath, workDir, writeRandomFile } from './fs-helpers.ts';
import { Cleanups, runCli, setup } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

async function env() {
  const remote = workDir('cli-up-remote');
  const local = workDir('cli-up-local');
  const e = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });
  return { ...e, remote, local };
}

describe('cli-client / 上传文件 / 上传成功', () => {
  test('cli-client / 上传文件 / 上传成功：3 MiB 的本地文件上传到远端不存在的路径，退出码 0，远端内容和本地一致', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = path.join(local, 'big.bin');
    const data = writeRandomFile(src, 3 * MiB);
    const target = path.join(remote, 'big.bin');
    expect(existsSync(target)).toBe(false);

    const cli = runCli(['upload', ...connArgs, src, remotePath(target)], e, cleanups);
    const exit = await cli.waitExit(30_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(readFileSync(target).equals(data)).toBe(true);
    // 成功时不输出；远端没有留下临时文件
    expect(cli.stdout).toBe('');
    expect(cli.stderr).toBe('');
    expect(names(remote)).toEqual(['big.bin']);
  }, 40_000);
});

describe('cli-client / 上传文件 / 远端已存在', () => {
  test('cli-client / 上传文件 / 远端已存在：不加 --overwrite，退出码 1，标准错误有 FS_FAILED 和 exists，远端文件没变', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const target = path.join(remote, 'exists.txt');
    const old = writeRandomFile(target, 1000);
    const src = path.join(local, 'new.txt');
    writeRandomFile(src, 2000);

    const cli = runCli(['upload', ...connArgs, src, remotePath(target)], e, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: FS_FAILED (exists)');
    expect(readFileSync(target).equals(old)).toBe(true);
    expect(names(remote)).toEqual(['exists.txt']);
  }, 20_000);
});

describe('cli-client / 上传文件 / 覆盖远端文件', () => {
  test('cli-client / 上传文件 / 覆盖远端文件：加 --overwrite，退出码 0，远端内容是新上传的', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const target = path.join(remote, 'exists.txt');
    writeRandomFile(target, 1000);
    const src = path.join(local, 'new.txt');
    const data = writeRandomFile(src, 2000);

    const cli = runCli(['upload', '--overwrite', ...connArgs, src, remotePath(target)], e, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(readFileSync(target).equals(data)).toBe(true);
    expect(names(remote)).toEqual(['exists.txt']);
  }, 20_000);
});

describe('cli-client / 上传文件 / 本地文件不存在', () => {
  test('cli-client / 上传文件 / 本地文件不存在：退出码 1，标准错误说明本地文件读不出来，远端没有出现目标文件', async () => {
    const { connArgs, env: e, remote, local } = await env();
    const src = path.join(local, 'missing.bin');
    expect(existsSync(src)).toBe(false);
    const target = path.join(remote, 'missing.bin');

    const cli = runCli(['upload', ...connArgs, src, remotePath(target)], e, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('deepsea: cannot read local file');
    expect(existsSync(target)).toBe(false);
    expect(names(remote)).toEqual([]);
  }, 20_000);
});
