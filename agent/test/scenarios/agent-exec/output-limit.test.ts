// 场景测试：agent-exec / 输出有上限。
// 默认 8 MiB 上限真实地测一次；字符边界、替换字符、响应帧上限这些细节用调小的 maxOutputBytes、maxResponseBytes 测。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import { EXEC_MAX_OUTPUT_BYTES, MAX_FRAME_BYTES } from '@deepsea/protocol';
import { makeTempDir } from '../../../../packages/test-kit/src/index.ts';
import { execWithTestShell, responseFrameBytes, utf8Bytes } from './helpers.ts';

let dir: string;
beforeEach(() => {
  dir = makeTempDir('agentexec');
});

/** 生成 n 个字节 c 的 shell 片段（c 是 tr 认识的字符，如 a 或 '\\001'）。 */
function bytesOf(n: number, c: string): string {
  return `head -c ${n} /dev/zero | tr '\\0' '${c}'`;
}

describe('agent-exec / 输出有上限', () => {
  test(
    'agent-exec / 输出有上限 / 输出超过上限：默认 8 MiB，stdout 截到上限以内，truncated 为 true，exitCode 是真实退出码，命令照常跑完',
    async () => {
      expect(EXEC_MAX_OUTPUT_BYTES).toBe(8 * 1024 * 1024);
      const total = EXEC_MAX_OUTPUT_BYTES + 1024 * 1024;
      // 输出之后再写一个标记文件，确认命令没有因为输出超限被提前结束。
      const command = `${bytesOf(total, 'a')}; echo tail >&2; echo done > done.txt; exit 7`;
      const r = await execWithTestShell({ command, cwd: dir });

      expect(r.truncated).toBe(true);
      expect(r.exitCode).toBe(7);
      expect(r.timedOut).toBe(false);
      expect(utf8Bytes(r.stdout)).toBeLessThanOrEqual(EXEC_MAX_OUTPUT_BYTES);
      expect(r.stdout.length).toBeGreaterThan(0);
      expect(/^a+$/.test(r.stdout)).toBe(true);
      // stderr 各自计数，没超限的那一路不受影响。
      expect(r.stderr).toBe('tail\n');
      expect(existsSync(path.join(dir, 'done.txt'))).toBe(true);
      // 整条响应放得进一帧。
      expect(responseFrameBytes(r)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    },
    30_000,
  );

  test('agent-exec / 输出有上限（细节）：恰好等于上限不算超过，多 1 个字节才截短', async () => {
    const atLimit = await execWithTestShell({ command: `${bytesOf(10, 'a')}; exit 4`, cwd: dir }, { maxOutputBytes: 10 });
    expect(atLimit.stdout).toBe('a'.repeat(10));
    expect(atLimit.truncated).toBe(false);
    expect(atLimit.exitCode).toBe(4);

    const over = await execWithTestShell({ command: `${bytesOf(11, 'a')}; exit 4`, cwd: dir }, { maxOutputBytes: 10 });
    expect(over.stdout).toBe('a'.repeat(10));
    expect(over.truncated).toBe(true);
    expect(over.exitCode).toBe(4);
  });

  test('agent-exec / 输出有上限（细节）：stderr 也有上限，和 stdout 分开计', async () => {
    const command = `printf 'out'; ${bytesOf(50, 'e')} >&2; exit 5`;
    const r = await execWithTestShell({ command, cwd: dir }, { maxOutputBytes: 10 });
    expect(r.stdout).toBe('out');
    expect(r.stderr).toBe('e'.repeat(10));
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(5);
  });

  test('agent-exec / 输出有上限（细节）：无法解码的字节换成替换字符', async () => {
    // 0xff、0xfe 在 UTF-8 里不可能出现，每个字节各换成一个 U+FFFD。
    const r = await execWithTestShell({ command: `printf 'ok\\xff\\xfeok'; exit 2`, cwd: dir });
    expect(r.stdout).toBe('ok��ok');
    expect(r.truncated).toBe(false);
    expect(r.exitCode).toBe(2);
  });

  test('agent-exec / 输出有上限（细节）：上限切断多字节字符时，在字符边界上截短，按 UTF-8 编码不超过上限', async () => {
    // 9 个 a 加「中」（E4 B8 AD），共 12 字节；上限 10 切在「中」的第 1 个字节之后。
    // 截下的 E4 解码成 U+FFFD（3 字节）会让结果变成 12 字节，必须再在字符边界上截短。
    const r = await execWithTestShell({ command: `printf 'aaaaaaaaa\\xe4\\xb8\\xad'; exit 6`, cwd: dir }, { maxOutputBytes: 10 });
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(6);
    expect(utf8Bytes(r.stdout)).toBeLessThanOrEqual(10);
    expect(r.stdout.isWellFormed()).toBe(true);
    // 只能是原文的前缀（a 的若干个），不会出现别的内容。
    expect(r.stdout).toMatch(/^a+$/);
  });

  test('agent-exec / 输出有上限（细节）：替换字符让解码结果超过上限时，同样截短到上限以内', async () => {
    // 10 个非法字节没有超过字节上限，但解码成 10 个 U+FFFD 是 30 字节，要截短到 10 字节以内。
    const r = await execWithTestShell({ command: `printf '${'\\xff'.repeat(10)}'; exit 3`, cwd: dir }, { maxOutputBytes: 10 });
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(3);
    expect(utf8Bytes(r.stdout)).toBeLessThanOrEqual(10);
    expect(r.stdout).toMatch(/^�+$/);
  });

  test('agent-exec / 输出有上限（细节，design.md 决策 10）：整条响应超过帧上限时截短较长的那一路', async () => {
    const maxResponseBytes = 2048;
    const command = `${bytesOf(5000, 'a')}; echo short >&2; exit 9`;
    const r = await execWithTestShell({ command, cwd: dir }, { maxResponseBytes });
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(9);
    expect(responseFrameBytes(r)).toBeLessThanOrEqual(maxResponseBytes);
    expect(r.stderr).toBe('short\n');
    expect(r.stdout).toMatch(/^a+$/);
  });

  test('agent-exec / 输出有上限（细节，design.md 决策 10）：控制字符经 JSON 转义变长，也按编码后的大小截短', async () => {
    // 1000 个 0x01 只有 1000 字节，但 JSON 里每个写成 \u0001（6 字节），编码后约 6000 字节。
    const maxResponseBytes = 2048;
    const r = await execWithTestShell({ command: `${bytesOf(1000, '\\001')}; exit 1`, cwd: dir }, { maxResponseBytes });
    expect(r.truncated).toBe(true);
    expect(r.exitCode).toBe(1);
    expect(responseFrameBytes(r)).toBeLessThanOrEqual(maxResponseBytes);
    expect(r.stdout).toMatch(/^\u0001+$/);
  });
});
