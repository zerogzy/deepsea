// 场景测试（Linux 专有）：cli-client / 列目录 / 名字含控制字符
// 依据：specs/cli-client/spec.md「列目录」；design.md 决策 14（名字里的控制字符写成 \xHH，反斜杠写成 \\）。
// Windows 的文件名不能含控制字符，宿主机上建不出这样的文件，所以放在开发 VM 上跑（pnpm test:vm）。
import { writeFileSync } from 'node:fs';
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
