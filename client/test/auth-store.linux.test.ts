// auth-store 在 Linux 上的真实权限位（Windows 上看不出，宿主机的单元测试注入 chmod 检查调用）。
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { AUTH_FILE, createAuthStore } from '../src/main/auth-store.ts';

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(`enc:${s.length}`),
  decryptString: () => 'deepsea-test-refresh',
};

test('已有的 auth.json 权限放宽过，保存后是 0o600', () => {
  const dir = makeTempDir('authstore');
  const file = path.join(dir, AUTH_FILE);
  writeFileSync(file, '{}');
  chmodSync(file, 0o644);
  createAuthStore({ dir, safeStorage }).save({ url: 'wss://localhost:1/client', caPem: null, username: 'alice', refreshToken: 'deepsea-test-refresh', expiresAt: '2027-01-23T00:00:00.000Z' });
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
