// 单元测试（Linux）：私钥文件的权限（p2-manager 任务 4.1、4.5，design.md 决策 2）。
import { statSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import {
  AGENT_ENTRY_KEY_FILE,
  CA_CERT_FILE,
  CA_KEY_FILE,
  CLIENT_ENTRY_CERT_FILE,
  CLIENT_ENTRY_KEY_FILE,
  ensureEntryCerts,
  initDataDir,
} from '../src/data-dir.ts';
import { resolveSettings } from '../src/settings.ts';

const mode = (file: string): number => statSync(file).mode & 0o777;

test('init 写出的三个私钥是 0600（带 skipAcl 也一样）；证书不是', async () => {
  const dir = path.join(makeTempDir('keys'), 'data');
  // umask 再宽也不影响：写完会 chmod
  const old = process.umask(0o000);
  try {
    await initDataDir({ dataDir: dir, username: 'admin', password: 'deepsea-test-linux-pass', skipAcl: true });
  } finally {
    process.umask(old);
  }
  for (const f of [CA_KEY_FILE, AGENT_ENTRY_KEY_FILE, CLIENT_ENTRY_KEY_FILE]) expect(mode(path.join(dir, f)), f).toBe(0o600);
  expect(mode(path.join(dir, CA_CERT_FILE)) & 0o044).not.toBe(0);
});

test('serve 重签证书时写的新私钥也是 0600', async () => {
  const dir = path.join(makeTempDir('keys'), 'data');
  await initDataDir({ dataDir: dir, username: 'admin', password: 'deepsea-test-linux-pass', skipAcl: true });
  const old = process.umask(0o000);
  try {
    const r = await ensureEntryCerts(dir, resolveSettings({ 'clientEntry.hostnames': ['deepsea.example.invalid'] }));
    expect(r.reissued).toEqual([CLIENT_ENTRY_CERT_FILE]);
  } finally {
    process.umask(old);
  }
  expect(mode(path.join(dir, CLIENT_ENTRY_KEY_FILE))).toBe(0o600);
});
