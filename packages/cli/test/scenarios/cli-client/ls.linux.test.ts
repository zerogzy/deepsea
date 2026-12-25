// 场景测试（Linux 专有）：cli-client / 列目录 / 名字含控制字符、名字不是合法 UTF-8
// 依据：specs/cli-client/spec.md「列目录」；design.md 决策 14（名字里的控制字符写成 \xHH，反斜杠写成 \\；
// omitted 大于 0 时，标准错误打印 "deepsea: <n> entries with non-UTF-8 names omitted"）、决策 7（fs.list 的 omitted）。
// Windows 的文件名不能含控制字符，也建不出名字含 0xFF 字节的文件，所以放在开发 VM 上跑（pnpm test:vm）。
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { remotePath, workDir } from './fs-helpers.ts';
import { Cleanups, runCli, setup } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 列目录 / 名字含控制字符', () => {
  test('cli-client / 列目录 / 名字含控制字符：名字含换行和 ESC 的文件在标准输出只占一行，输出里没有原样的 ESC', async () => {
    const remote = workDir('cli-ls-remote');
    const evil = 'a\nb\u001b[31mc';
    writeFileSync(path.join(remote, evil), 'x');
    writeFileSync(path.join(remote, 'plain.txt'), 'y');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });

    const cli = runCli(['ls', ...connArgs, remotePath(remote)], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(cli.stdout).not.toContain('\u001b');
    const lines = cli.stdout.split('\n');
    expect(lines.pop()).toBe('');
    // 两个条目，各占一行；含控制字符的名字转义后排在 plain.txt 前面（'a' < 'p'）
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- 1 \S+ a\\x0[aA]b\\x1[bB]\[31mc$/);
    expect(lines[1]).toMatch(/^- 1 \S+ plain\.txt$/);
  }, 20_000);
});

describe('cli-client / 列目录 / 名字不是合法 UTF-8（审查意见 F-cli-3）', () => {
  test('F-cli-3：名字含 0xFF 字节的文件不列出，退出码 0，标准错误提示 1 entries with non-UTF-8 names omitted', async () => {
    const remote = workDir('cli-ls-remote');
    // 名字 "bad" + 0xFF + ".txt"，用 Buffer 路径建
    const badName = Buffer.concat([Buffer.from('bad'), Buffer.from([0xff]), Buffer.from('.txt')]);
    writeFileSync(Buffer.concat([Buffer.from(`${remote}/`), badName]), 'x');
    writeFileSync(path.join(remote, 'plain.txt'), 'y');
    // 前提：目录里确实有这个名字的条目
    const raw = readdirSync(remote, { encoding: 'buffer' });
    expect(raw.some((n) => n.equals(badName))).toBe(true);
    expect(raw).toHaveLength(2);
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });

    const cli = runCli(['ls', ...connArgs, remotePath(remote)], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    expect(cli.stderrLines()).toContain('deepsea: 1 entries with non-UTF-8 names omitted');
    const lines = cli.stdout.split('\n');
    expect(lines.pop()).toBe('');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- 1 \S+ plain\.txt$/);
    expect(cli.stdout).not.toContain('bad');
  }, 20_000);
});
