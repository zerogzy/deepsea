// 场景测试：cli-client / 列目录
// 依据：specs/cli-client/spec.md「列目录」；design.md 决策 14（moor ls [连接选项] <远端路径>；每行
// "<类型> <大小> <修改时间> <名字>"，类型 d 目录、- 文件、l 符号链接、? 其他，修改时间是 UTC 的 ISO 8601，按名字的码点排序；
// FS 错误打印 "moor: FS_FAILED (<reason>)"）、决策 7（fs.list）。
// 「名字含控制字符」在 ls.linux.test.ts：Windows 的文件名不能含控制字符，宿主机上建不出这样的文件。
import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import { remotePath, workDir, writeRandomFile } from './fs-helpers.ts';
import { Cleanups, runCli, setup } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 一行输出：类型、大小、修改时间、名字（名字可以含空格，取到行尾）。 */
const LINE = /^([-dl?]) (\d+) (\S+) (.+)$/;
/** UTC 的 ISO 8601，例如 2026-12-22T08:00:00.000Z 或不带毫秒。 */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe('cli-client / 列目录 / 列出目录', () => {
  test('cli-client / 列目录 / 列出目录：a.txt、子目录 sub、隐藏文件 .hidden，退出码 0，3 行，每行看得出类型和名字', async () => {
    const remote = workDir('cli-ls-remote');
    writeRandomFile(path.join(remote, 'a.txt'), 123);
    mkdirSync(path.join(remote, 'sub'));
    writeRandomFile(path.join(remote, '.hidden'), 7);
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });

    const cli = runCli(['ls', ...connArgs, remotePath(remote)], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(0);
    const lines = cli.stdout.split('\n');
    expect(lines.pop()).toBe('');
    expect(lines).toHaveLength(3);
    const parsed = lines.map((l) => {
      const m = LINE.exec(l);
      expect(m, `line ${JSON.stringify(l)}`).not.toBeNull();
      return { type: m![1], size: Number(m![2]), mtime: m![3]!, name: m![4] };
    });
    // 按名字的码点排序：'.' < 'a' < 's'
    expect(parsed.map((p) => [p.type, p.name])).toEqual([
      ['-', '.hidden'],
      ['-', 'a.txt'],
      ['d', 'sub'],
    ]);
    expect(parsed[0]!.size).toBe(7);
    expect(parsed[1]!.size).toBe(123);
    for (const p of parsed) {
      expect(p.mtime).toMatch(ISO_UTC);
      const actual = statSync(path.join(remote, p.name!)).mtimeMs;
      expect(Math.abs(Date.parse(p.mtime) - actual)).toBeLessThan(1000);
    }
    expect(cli.stderr).toBe('');
  }, 20_000);
});

describe('cli-client / 列目录 / 列不存在的目录', () => {
  test('cli-client / 列目录 / 列不存在的目录：退出码 1，标准错误有 FS_FAILED 和 not_found', async () => {
    const remote = workDir('cli-ls-remote');
    const { connArgs, env } = await setup(cleanups, { claude: loadRecording('single'), homeDir: remote });

    const cli = runCli(['ls', ...connArgs, `${remotePath(remote)}/no-such-dir`], env, cleanups);
    const exit = await cli.waitExit(15_000);

    expect(exit.code, cli.describe()).toBe(1);
    expect(cli.stderrLines()).toContain('moor: FS_FAILED (not_found)');
    expect(cli.stdout).toBe('');
  }, 20_000);
});
