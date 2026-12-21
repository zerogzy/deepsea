import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { testShell } from '../src/index.ts';

test('testShell 找到的 bash 能执行命令', () => {
  const sh = testShell();
  const r = spawnSync(sh.path, [...sh.args, 'echo hi; exit 3'], { encoding: 'utf8' });
  expect(r.stdout).toBe('hi\n');
  expect(r.status).toBe(3);
});
