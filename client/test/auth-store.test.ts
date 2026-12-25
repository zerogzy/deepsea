// auth-store（p1c design.md 决策 3；p2-manager design.md 决策 17）：没有系统加密存储时不写凭据；退出登录删凭据；
// 写文件后 chmod；P1c 的旧格式当作没登录。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { AUTH_FILE, createAuthStore } from '../src/main/auth-store.ts';
import type { SafeStorageLike } from '../src/main/auth-store.ts';

/** 假的记住登录的凭据（不是 deepsea_rt_ 的真格式）。 */
const REFRESH = 'deepsea-test-refresh-plain';
const EXPIRES = '2027-01-23T00:00:00.000Z';
const USER = 'alice';
const CA = '-----BEGIN CERTIFICATE-----\nDEEPSEATEST\n-----END CERTIFICATE-----\n';
const URL = 'wss://localhost:1/client';

/** 假的加密：反转再加前缀，密文里不含原文。 */
function fakeSafeStorage(available = true): SafeStorageLike & { decrypts: number } {
  const store = {
    decrypts: 0,
    isEncryptionAvailable: () => available,
    encryptString: (s: string) => Buffer.from(`enc:${[...s].reverse().join('')}`, 'utf8'),
    decryptString: (b: Buffer) => {
      store.decrypts++;
      const t = b.toString('utf8');
      if (!t.startsWith('enc:')) throw new Error('bad ciphertext');
      return [...t.slice(4)].reverse().join('');
    },
  };
  return store;
}

const fileText = (dir: string): string => readFileSync(path.join(dir, AUTH_FILE), 'utf8');
const toSave = (caPem: string | null = CA) => ({ url: URL, caPem, username: USER, refreshToken: REFRESH, expiresAt: EXPIRES });

describe('auth-store', () => {
  test('保存后读回地址、CA、用户名、凭据和到期时间；文件里没有凭据原文', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    expect(store.save(toSave())).toEqual({ tokenSaved: true });
    expect(fileText(dir)).not.toContain(REFRESH);
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: CA, username: USER, expiresAt: EXPIRES, refreshEnc: expect.any(String) });
    expect(createAuthStore({ dir, safeStorage: fakeSafeStorage() }).load()).toEqual({ url: URL, caPem: CA, username: USER, refreshToken: REFRESH, expiresAt: EXPIRES });
  });

  test('系统加密存储不可用时不写凭据和到期时间，读回的凭据为 null', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage(false) });
    expect(store.save(toSave(null))).toEqual({ tokenSaved: false });
    expect(fileText(dir)).not.toContain(REFRESH);
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: null, username: USER });
    expect(store.load()).toEqual({ url: URL, caPem: null, username: USER, refreshToken: null, expiresAt: null });
  });

  test('退出登录删掉凭据和到期时间，地址、CA 和用户名保留', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    store.save(toSave());
    store.clearToken();
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: CA, username: USER });
    expect(store.load()).toEqual({ url: URL, caPem: CA, username: USER, refreshToken: null, expiresAt: null });
  });

  test('没有文件时 load 返回 null，clearToken 什么也不做', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    expect(store.load()).toBeNull();
    store.clearToken();
    expect(readdirSync(dir).filter((n) => n.startsWith('auth'))).toEqual([]);
  });

  test('格式不对的文件：load 返回 null，clearToken 整个删掉', () => {
    const dir = makeTempDir('authstore');
    writeFileSync(path.join(dir, AUTH_FILE), `{"url":1,"refreshEnc":"${REFRESH}"}`);
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    expect(store.load()).toBeNull();
    store.clearToken();
    expect(readdirSync(dir).filter((n) => n.startsWith('auth'))).toEqual([]);
  });

  test('密文解不开时当作没存凭据', () => {
    const dir = makeTempDir('authstore');
    writeFileSync(path.join(dir, AUTH_FILE), JSON.stringify({ url: URL, ca: null, username: USER, expiresAt: EXPIRES, refreshEnc: Buffer.from('garbage').toString('base64') }));
    expect(createAuthStore({ dir, safeStorage: fakeSafeStorage() }).load()).toEqual({ url: URL, caPem: null, username: USER, refreshToken: null, expiresAt: null });
  });

  test('读凭据时系统加密存储不可用：不去解密，凭据为 null', () => {
    const dir = makeTempDir('authstore');
    createAuthStore({ dir, safeStorage: fakeSafeStorage() }).save(toSave(null));
    const unavailable = fakeSafeStorage(false);
    expect(createAuthStore({ dir, safeStorage: unavailable }).load()).toEqual({ url: URL, caPem: null, username: USER, refreshToken: null, expiresAt: null });
    expect(unavailable.decrypts).toBe(0);
  });

  test('每次写文件后把 auth.json 改成 0o600，不留临时文件', () => {
    const dir = makeTempDir('authstore');
    const calls: Array<[string, number]> = [];
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage(), chmod: (f, m) => calls.push([f, m]) });
    store.save(toSave());
    store.clearToken();
    const target = path.join(dir, AUTH_FILE);
    expect(calls.filter(([f]) => f === target)).toEqual([
      [target, 0o600],
      [target, 0o600],
    ]);
    expect(readdirSync(dir).filter((n) => n.startsWith('auth'))).toEqual([AUTH_FILE]);
  });

  // p2-manager tasks.md 18.5：P1c 保存的是客户端 token（tokenEnc），P2 起不能用了
  test('P1c 旧格式的 auth.json：当作没登录，删掉 token 字段，地址和 CA 留着', () => {
    const dir = makeTempDir('authstore');
    const oldToken = 'deepsea-test-old-client-token';
    const safe = fakeSafeStorage();
    writeFileSync(path.join(dir, AUTH_FILE), JSON.stringify({ url: URL, ca: CA, tokenEnc: safe.encryptString(oldToken).toString('base64') }));
    const store = createAuthStore({ dir, safeStorage: safe });
    expect(store.load()).toEqual({ url: URL, caPem: CA, username: '', refreshToken: null, expiresAt: null });
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: CA, username: '' });
    expect(safe.decrypts).toBe(0);
    // 再读一次照样是没登录
    expect(store.load()).toEqual({ url: URL, caPem: CA, username: '', refreshToken: null, expiresAt: null });
  });

  test('只有凭据密文、没有到期时间的文件：凭据照样读出，到期时间为 null', () => {
    const dir = makeTempDir('authstore');
    const safe = fakeSafeStorage();
    writeFileSync(path.join(dir, AUTH_FILE), JSON.stringify({ url: URL, ca: null, username: USER, refreshEnc: safe.encryptString(REFRESH).toString('base64') }));
    expect(createAuthStore({ dir, safeStorage: safe }).load()).toEqual({ url: URL, caPem: null, username: USER, refreshToken: REFRESH, expiresAt: null });
  });
});
