// 单元测试：管理端专用方法的常量和 schema 里场景测试没覆盖的细节（p2-manager 任务 3.4，design.md 决策 9、13）。
import { describe, expect, test } from 'vitest';
import {
  MANAGER_METHODS,
  MANAGER_METHOD_PREFIX,
  MANAGER_METHOD_TIMEOUT_MS,
  METHODS,
  parseManagerParams,
  parseManagerResult,
  parseSignInFailedData,
} from '../src/index.ts';
import type { AgentHealth } from '../src/index.ts';

const health: AgentHealth = {
  claudeVersion: '2.1.330 (Claude Code)',
  auth: null,
  disk: null,
  memory: null,
  connectors: ['Gmail'],
  connectorsCheckedAt: null,
  quota: null,
  quotaError: null,
  quotaCheckedAt: null,
};

describe('管理端专用方法的常量', () => {
  test('等待时长照决策 9 的表', () => {
    expect(MANAGER_METHOD_TIMEOUT_MS).toEqual({
      'agent.signIn.start': 75_000,
      'agent.signIn.submit': 90_000,
      'agent.signIn.cancel': 10_000,
      'agent.logout': 30_000,
      'agent.health': 30_000,
      'agent.usage': 120_000,
      'agent.setReclaim': 10_000,
    });
  });

  test('七个方法都以 agent. 开头，使用端的方法没有一个以它开头', () => {
    for (const m of MANAGER_METHODS) expect(m.startsWith(MANAGER_METHOD_PREFIX)).toBe(true);
    for (const m of METHODS) expect(m.startsWith(MANAGER_METHOD_PREFIX)).toBe(false);
  });
});

describe('schema 的细节', () => {
  test('SIGN_IN_FAILED 的 data 多带字段时，原因照常认出', () => {
    expect(parseSignInFailedData({ reason: 'code_rejected', extra: 1 })).toEqual({ reason: 'code_rejected' });
  });

  test('原因的大小写不同按未知处理', () => {
    expect(parseSignInFailedData({ reason: 'CODE_REJECTED' })).toEqual({ reason: 'unknown' });
  });

  test('code 里的非 ASCII 字符（不是控制字符）通过', () => {
    expect(parseManagerParams('agent.signIn.submit', { code: 'abc#é中' })).toEqual({ ok: true, params: { code: 'abc#é中' } });
  });

  test('结果里的 __proto__ 键不通过（多余字段），不污染原型', () => {
    const r = parseManagerResult('agent.health', JSON.parse(`{${JSON.stringify(health).slice(1, -1)},"__proto__":{"polluted":true}}`));
    expect(r.ok).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('字节数超过安全整数的不通过', () => {
    expect(parseManagerResult('agent.health', { ...health, disk: { totalBytes: 2 ** 60, freeBytes: 0 } }).ok).toBe(false);
  });

  test('一万行合法的用量照常通过', () => {
    const days = Array.from({ length: 10000 }, (_, i) => ({
      day: '2026-12-24',
      model: `m${i}`,
      inputTokens: i,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: i % 2 === 0 ? null : 0.5,
    }));
    const r = parseManagerResult('agent.usage', { days });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result.days).toHaveLength(10000);
  });
});
