// 单元测试：管理端专用方法的常量和 schema 里场景测试没覆盖的细节（p2-manager 任务 3.4，design.md 决策 9、13）。
import { describe, expect, test } from 'vitest';
import {
  MANAGER_METHODS,
  MANAGER_METHOD_PREFIX,
  MANAGER_METHOD_TIMEOUT_MS,
  METHODS,
  decodeAtAgent,
  decodeFromClient,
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
  agentVersion: null,
  lastUpgrade: null,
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
      // p3b-vm-access design.md 决策 9 的表
      'agent.upgrade.begin': 10_000,
      'agent.upgrade.chunk': 30_000,
      'agent.upgrade.commit': 60_000,
      'agent.upgrade.abort': 10_000,
    });
  });

  test('管理端专用的方法都以 agent. 开头，使用端的方法没有一个以它开头', () => {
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

describe('中转端解码管理端专用方法（决策 9，任务 9.4）', () => {
  const at = (frame: unknown) => decodeAtAgent({ data: JSON.stringify(frame), binary: false });

  test('cid 为 mgr：解出请求，参数按 schema 校验', () => {
    const r = at({ ch: 'rpc', id: 'm1', method: 'agent.setReclaim', params: { idleMs: 1, unattendedMs: 2 }, cid: 'mgr' });
    expect(r).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'm1', method: 'agent.setReclaim', params: { idleMs: 1, unattendedMs: 2 }, cid: 'mgr' } });
  });

  test('cid 不是 mgr：回 UNKNOWN_METHOD，不解出请求', () => {
    for (const cid of ['c3', 'MGR', 'mgr1', 'c1']) {
      const r = at({ ch: 'rpc', id: 'm1', method: 'agent.logout', params: {}, cid });
      expect(r.kind, cid).toBe('reply');
      if (r.kind === 'reply') expect(r.error.code, cid).toBe('UNKNOWN_METHOD');
    }
  });

  // 第 1 轮审查 C9：每个管理端方法都要守住，不只 agent.logout。参数照各方法合格的给，排除"参数不对"的干扰
  const VALID_PARAMS: { [M in (typeof MANAGER_METHODS)[number]]: unknown } = {
    'agent.signIn.start': {},
    'agent.signIn.submit': { code: 'deepsea-test-code' },
    'agent.signIn.cancel': {},
    'agent.logout': {},
    'agent.health': {},
    'agent.usage': {},
    'agent.setReclaim': { idleMs: 1, unattendedMs: 2 },
    // p3b-vm-access：升级的四个方法
    'agent.upgrade.begin': { version: '0123456789abcdef', size: 1000, sha256: 'a'.repeat(64) },
    'agent.upgrade.chunk': { offset: 0, data: 'AAAA' },
    'agent.upgrade.commit': {},
    'agent.upgrade.abort': {},
  };

  test.each([...MANAGER_METHODS])('%s：cid 为 mgr 时解出（前提），cid 不是 mgr 时回 UNKNOWN_METHOD', (method) => {
    expect(at({ ch: 'rpc', id: 'm1', method, params: VALID_PARAMS[method], cid: 'mgr' }).kind).toBe('ok');
    for (const cid of ['c3', 'MGR', 'mgr1', 'c1']) {
      const r = at({ ch: 'rpc', id: 'm1', method, params: VALID_PARAMS[method], cid });
      expect(r.kind, cid).toBe('reply');
      if (r.kind === 'reply') expect(r.error.code, cid).toBe('UNKNOWN_METHOD');
    }
  });

  test.each([...MANAGER_METHODS])('%s：使用端发给管理端时回 UNKNOWN_METHOD', (method) => {
    const r = decodeFromClient({ data: JSON.stringify({ ch: 'rpc', id: 'r1', method, params: VALID_PARAMS[method] }), binary: false });
    expect(r.kind).toBe('reply');
    if (r.kind === 'reply') expect(r.error.code).toBe('UNKNOWN_METHOD');
  });

  test('cid 缺失或不合格：回 BAD_REQUEST', () => {
    for (const cid of [undefined, '', 5, null, 'mgr ']) {
      const r = at({ ch: 'rpc', id: 'm1', method: 'agent.logout', params: {}, cid });
      expect(r.kind, String(cid)).toBe('reply');
      if (r.kind === 'reply') expect(r.error.code, String(cid)).toBe('BAD_REQUEST');
    }
  });

  test('cid 为 mgr、参数不合格：回 BAD_REQUEST，不带收到的值', () => {
    const r = at({ ch: 'rpc', id: 'm1', method: 'agent.signIn.submit', params: { code: 'abc#def', extra: 'deepsea_secret_value' }, cid: 'mgr' });
    expect(r.kind).toBe('reply');
    if (r.kind === 'reply') {
      expect(r.error.code).toBe('BAD_REQUEST');
      expect(JSON.stringify(r.error)).not.toContain('deepsea_secret_value');
    }
  });

  test('以 agent. 开头但不在 MANAGER_METHODS 里：即使 cid 为 mgr 也回 UNKNOWN_METHOD', () => {
    const r = at({ ch: 'rpc', id: 'm1', method: 'agent.shell', params: {}, cid: 'mgr' });
    expect(r.kind).toBe('reply');
    if (r.kind === 'reply') expect(r.error.code).toBe('UNKNOWN_METHOD');
  });

  test('cid 为 mgr 的普通方法照常解出（审计订阅用 session.list、session.subscribe）', () => {
    expect(at({ ch: 'rpc', id: 'm2', method: 'session.list', params: {}, cid: 'mgr' }).kind).toBe('ok');
  });
});

describe('结果里字段的大小上限（第 1 轮审查 C2）', () => {
  const auth = {
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'user@example.invalid',
    orgId: 'org',
    orgName: 'Org',
    subscriptionType: 'max',
    planTier: 'max_5x',
    loginExpiresAt: '2027-01-01T00:00:00.000Z',
  };
  const quota = { fiveHour: { percent: 1, resetsAt: '2026-12-24T05:00:00.000Z' }, sevenDay: { percent: 2, resetsAt: null } };
  const full: AgentHealth = { ...health, auth, connectorsCheckedAt: 'x', quota, quotaCheckedAt: 'x' };
  const ok = (h: unknown): boolean => parseManagerResult('agent.health', h).ok;
  const usageRow = (over: Record<string, unknown> = {}) => ({
    day: '2026-12-24',
    model: 'm',
    inputTokens: 1,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    ...over,
  });
  const okDays = (days: unknown[]): boolean => parseManagerResult('agent.usage', { days }).ok;

  test('合法的基准结果通过', () => {
    expect(ok(full)).toBe(true);
  });

  const textFields: [string, (h: AgentHealth, v: string) => AgentHealth][] = [
    ['claudeVersion', (h, v) => ({ ...h, claudeVersion: v })],
    ['connectorsCheckedAt', (h, v) => ({ ...h, connectorsCheckedAt: v })],
    ['quotaCheckedAt', (h, v) => ({ ...h, quotaCheckedAt: v })],
    ...(['authMethod', 'email', 'orgId', 'orgName', 'subscriptionType', 'planTier', 'loginExpiresAt'] as const).map(
      (k): [string, (h: AgentHealth, v: string) => AgentHealth] => [`auth.${k}`, (h, v) => ({ ...h, auth: { ...auth, [k]: v } })],
    ),
    ['quota.fiveHour.resetsAt', (h, v) => ({ ...h, quota: { ...quota, fiveHour: { percent: 1, resetsAt: v } } })],
  ];

  test.each(textFields)('%s 正好 1024 个字符通过，1025 个不通过', (_name, set) => {
    expect(ok(set(full, 'a'.repeat(1024)))).toBe(true);
    expect(ok(set(full, 'a'.repeat(1025)))).toBe(false);
  });

  test('连接器名字正好 256 个字符通过，257 个不通过', () => {
    expect(ok({ ...full, connectors: ['a'.repeat(256)] })).toBe(true);
    expect(ok({ ...full, connectors: ['ok', 'a'.repeat(257)] })).toBe(false);
  });

  test('连接器正好 100 个通过，101 个不通过', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
    expect(ok({ ...full, connectors: names(100) })).toBe(true);
    expect(ok({ ...full, connectors: names(101) })).toBe(false);
  });

  test('模型名正好 128 个字符通过，129 个不通过', () => {
    expect(okDays([usageRow({ model: 'm'.repeat(128) })])).toBe(true);
    expect(okDays([usageRow({ model: 'm'.repeat(129) })])).toBe(false);
  });

  test('days 正好 401×51 行通过，多一行不通过', () => {
    const rows = Array.from({ length: 401 * 51 }, () => usageRow());
    expect(okDays(rows)).toBe(true);
    expect(okDays([...rows, usageRow()])).toBe(false);
  });

  test.each(['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-12-00', '2026-12-32', '2026-04-31'])(
    'day 为不存在的日期 %s 不通过',
    (day) => {
      expect(okDays([usageRow({ day })])).toBe(false);
    },
  );

  test('闰年的 2 月 29 日、年末通过', () => {
    expect(okDays([usageRow({ day: '2024-02-29' }), usageRow({ day: '2026-12-31' }), usageRow({ day: '2027-01-01' })])).toBe(true);
  });
});
