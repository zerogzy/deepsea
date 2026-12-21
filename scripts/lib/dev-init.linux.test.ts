// dev-init 的文件权限（统一审查第 1 轮 功能-4/安全-3）：Windows 不支持 POSIX 权限位，放在 Linux 上测。
import { lstatSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { devInit } from './dev-init.ts';

const SECRET_FILES = ['ca.key', 'server.key', 'agent.token', 'client.token'];

test('新建时私钥和 token 只有属主可读写', async () => {
  const dir = makeTempDir('devinit');
  await devInit({ dir });
  for (const f of SECRET_FILES) expect(statSync(path.join(dir, f)).mode & 0o777, f).toBe(0o600);
});

test('--force 覆盖原本 0644 的文件后，权限收紧为 0600', async () => {
  const dir = makeTempDir('devinit');
  for (const f of SECRET_FILES) writeFileSync(path.join(dir, f), 'old\n', { mode: 0o644 });
  for (const f of SECRET_FILES) expect(statSync(path.join(dir, f)).mode & 0o777).toBe(0o644);
  await devInit({ dir, force: true });
  for (const f of SECRET_FILES) expect(statSync(path.join(dir, f)).mode & 0o777, f).toBe(0o600);
});

// 统一审查第 2 轮安全-3：覆盖时先删再独占新建，不写到链接指向的地方
test('--force 时已有文件是符号链接：不写到链接指向的文件，换成新的普通文件', async () => {
  const dir = makeTempDir('devinit');
  const outside = path.join(makeTempDir('devinit-outside'), 'victim');
  writeFileSync(outside, 'untouched\n', { mode: 0o644 });
  symlinkSync(outside, path.join(dir, 'agent.token'));
  await devInit({ dir, force: true });
  expect(readFileSync(outside, 'utf8')).toBe('untouched\n');
  expect(statSync(outside).mode & 0o777).toBe(0o644);
  const st = lstatSync(path.join(dir, 'agent.token'));
  expect(st.isSymbolicLink()).toBe(false);
  expect(st.mode & 0o777).toBe(0o600);
});
