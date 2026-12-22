// auth-store（p1c design.md 决策 3）：没有系统加密存储时不写 token；退出登录删 token；写文件后 chmod。
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeTempDir } from '../../packages/test-kit/src/index.ts';
import { AUTH_FILE, createAuthStore } from '../src/main/auth-store.ts';
import type { SafeStorageLike } from '../src/main/auth-store.ts';

const TOKEN = 'moor-test-token-plain';
const CA = '-----BEGIN CERTIFICATE-----\nMOORTEST\n-----END CERTIFICATE-----\n';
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

describe('auth-store', () => {
  test('保存后读回地址、CA 和 token；文件里没有 token 原文', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    expect(store.save({ url: URL, caPem: CA, token: TOKEN })).toEqual({ tokenSaved: true });
    expect(fileText(dir)).not.toContain(TOKEN);
    expect(JSON.parse(fileText(dir))).toMatchObject({ url: URL, ca: CA, tokenEnc: expect.any(String) });
    expect(createAuthStore({ dir, safeStorage: fakeSafeStorage() }).load()).toEqual({ url: URL, caPem: CA, token: TOKEN });
  });

  test('系统加密存储不可用时不写 token 字段，读回的 token 为 null', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage(false) });
    expect(store.save({ url: URL, caPem: null, token: TOKEN })).toEqual({ tokenSaved: false });
    expect(fileText(dir)).not.toContain(TOKEN);
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: null });
    expect(store.load()).toEqual({ url: URL, caPem: null, token: null });
  });

  test('退出登录删掉 token 字段，地址和 CA 保留', () => {
    const dir = makeTempDir('authstore');
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    store.save({ url: URL, caPem: CA, token: TOKEN });
    store.clearToken();
    expect(JSON.parse(fileText(dir))).toEqual({ url: URL, ca: CA });
    expect(store.load()).toEqual({ url: URL, caPem: CA, token: null });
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
    writeFileSync(path.join(dir, AUTH_FILE), `{"url":1,"tokenEnc":"${TOKEN}"}`);
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage() });
    expect(store.load()).toBeNull();
    store.clearToken();
    expect(readdirSync(dir).filter((n) => n.startsWith('auth'))).toEqual([]);
  });

  test('密文解不开时当作没存 token', () => {
    const dir = makeTempDir('authstore');
    writeFileSync(path.join(dir, AUTH_FILE), JSON.stringify({ url: URL, ca: null, tokenEnc: Buffer.from('garbage').toString('base64') }));
    expect(createAuthStore({ dir, safeStorage: fakeSafeStorage() }).load()).toEqual({ url: URL, caPem: null, token: null });
  });

  test('读 token 时系统加密存储不可用：不去解密，token 为 null', () => {
    const dir = makeTempDir('authstore');
    createAuthStore({ dir, safeStorage: fakeSafeStorage() }).save({ url: URL, caPem: null, token: TOKEN });
    const unavailable = fakeSafeStorage(false);
    expect(createAuthStore({ dir, safeStorage: unavailable }).load()).toEqual({ url: URL, caPem: null, token: null });
    expect(unavailable.decrypts).toBe(0);
  });

  test('每次写文件后把 auth.json 改成 0o600，不留临时文件', () => {
    const dir = makeTempDir('authstore');
    const calls: Array<[string, number]> = [];
    const store = createAuthStore({ dir, safeStorage: fakeSafeStorage(), chmod: (f, m) => calls.push([f, m]) });
    store.save({ url: URL, caPem: CA, token: TOKEN });
    store.clearToken();
    const target = path.join(dir, AUTH_FILE);
    expect(calls.filter(([f]) => f === target)).toEqual([
      [target, 0o600],
      [target, 0o600],
    ]);
    expect(readdirSync(dir).filter((n) => n.startsWith('auth'))).toEqual([AUTH_FILE]);
  });

});
