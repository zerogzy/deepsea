// 录制文件里是未脱敏的对话和账号信息，在 VM 里只给自己读（design.md 决策 15）。
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { trackChild } from '../src/processes.ts';
import { createRecordingSpawn } from '../src/recording.ts';
import { makeTempDir } from '../src/temp.ts';

test('录制目录权限 700，录制文件权限 600', async () => {
  const dir = path.join(makeTempDir('rec'), 'recordings');
  const file = await new Promise<string>((resolve) => {
    const child = createRecordingSpawn({ dir, onFinished: resolve })({
      command: 'true',
      args: [],
      env: { PATH: process.env.PATH },
      signal: new AbortController().signal,
    });
    trackChild(child);
  });
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

test('录制目录已存在且权限较宽时，收紧到 700', async () => {
  const dir = path.join(makeTempDir('rec'), 'recordings');
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);
  await new Promise<string>((resolve) => {
    trackChild(
      createRecordingSpawn({ dir, onFinished: resolve })({
        command: 'true',
        args: [],
        env: { PATH: process.env.PATH },
        signal: new AbortController().signal,
      }),
    );
  });
  expect(statSync(dir).mode & 0o777).toBe(0o700);
});
