// 用量扫描打开会话记录时依赖 Linux 的部分（只在 Linux 上跑，pnpm test:vm；第 1 轮审查 C7）：
// 列目录和打开之间，文件可能被换成命名管道或符号链接。readTranscript 打开时不跟符号链接、不等命名管道的写入方，
// 打开后对文件描述符 fstat，不是普通文件就跳过。
// 做法：在 deepsea-test- 临时目录里直接造命名管道（mkfifo）和指向普通文件的符号链接，交给 readTranscript。
import { execFileSync } from 'node:child_process';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { readTranscript } from '../src/usage/scan.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const LINE = JSON.stringify({
  type: 'assistant',
  timestamp: '2026-12-01T10:00:00.000Z',
  requestId: 'req_a',
  message: { id: 'msg_a', model: 'claude-opus-4-6', usage: { input_tokens: 3, output_tokens: 0 } },
});

function work(): string {
  const d = makeTempDir('usage-scan-linux');
  dirs.push(d);
  return d;
}

test('前提：普通文件照常读出', async () => {
  const d = work();
  const file = path.join(d, 's.jsonl');
  writeFileSync(file, `${LINE}\n`);
  const r = await readTranscript(file);
  expect(r?.entry.turns).toHaveLength(1);
});

test('命名管道（没有写入方）：很快返回 null，不卡住', async () => {
  const d = work();
  const fifo = path.join(d, 's.jsonl');
  execFileSync('mkfifo', [fifo]);
  const t0 = Date.now();
  expect(await readTranscript(fifo)).toBeNull();
  expect(Date.now() - t0).toBeLessThan(1000);
});

test('符号链接（指向普通文件）：打开失败，不读链接指向的文件', async () => {
  const d = work();
  const target = path.join(d, 'target.jsonl');
  writeFileSync(target, `${LINE}\n`);
  const link = path.join(d, 's.jsonl');
  symlinkSync(target, link);
  await expect(readTranscript(link)).rejects.toMatchObject({ code: 'ELOOP' });
});
