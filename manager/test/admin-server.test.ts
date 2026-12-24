// 单元测试：后台的 Host、Origin 检查（p2-manager 任务 5.4，design.md 决策 7）。
import { describe, expect, test } from 'vitest';
import { isAllowedHost, isAllowedOrigin } from '../src/admin/server.ts';

const PORT = 18440;

describe('isAllowedHost', () => {
  test('127.0.0.1 和 localhost 带实际端口才合格，localhost 不区分大小写', () => {
    expect(isAllowedHost(`127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`localhost:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`LocalHost:${PORT}`, PORT)).toBe(true);
    expect(isAllowedHost(`LOCALHOST:${PORT}`, PORT)).toBe(true);
  });

  test('不带端口、端口不对、别的主机、没有 Host 都不合格', () => {
    for (const h of [
      '127.0.0.1',
      'localhost',
      `127.0.0.1:${PORT + 1}`,
      `localhost:${PORT + 1}`,
      `127.0.0.1:0${PORT}`,
      `127.0.0.1:${PORT} `,
      `evil.example.invalid:${PORT}`,
      `localhost.evil.example.invalid:${PORT}`,
      `127.0.0.2:${PORT}`,
      `[::1]:${PORT}`,
      `0.0.0.0:${PORT}`,
      '',
    ]) {
      expect(isAllowedHost(h, PORT), h).toBe(false);
    }
    expect(isAllowedHost(undefined, PORT)).toBe(false);
  });

  test('还没监听（端口未知）时一律不合格', () => {
    expect(isAllowedHost('127.0.0.1:-1', -1)).toBe(false);
  });
});

describe('isAllowedOrigin', () => {
  test('http://127.0.0.1 和 http://localhost 带实际端口才合格', () => {
    expect(isAllowedOrigin(`http://127.0.0.1:${PORT}`, PORT)).toBe(true);
    expect(isAllowedOrigin(`http://localhost:${PORT}`, PORT)).toBe(true);
  });

  test('null、协议不对、端口不对、不带端口、别的主机、带路径、没有 Origin 都不合格', () => {
    for (const o of [
      'null',
      `https://127.0.0.1:${PORT}`,
      `https://localhost:${PORT}`,
      `ws://127.0.0.1:${PORT}`,
      `http://127.0.0.1:${PORT + 1}`,
      'http://127.0.0.1',
      'http://localhost',
      `http://evil.example.invalid:${PORT}`,
      `http://localhost.evil.example.invalid:${PORT}`,
      `http://127.0.0.1:${PORT}/`,
      `http://127.0.0.1:${PORT}.evil.example.invalid`,
      `http://[::1]:${PORT}`,
      '',
    ]) {
      expect(isAllowedOrigin(o, PORT), o).toBe(false);
    }
    expect(isAllowedOrigin(undefined, PORT)).toBe(false);
  });
});
