// 场景测试：wire-protocol 的 P2 增量（解码层和 schema）
//
// 依据：
//   - openspec/changes/p2-manager/specs/wire-protocol/spec.md
//       「P2 新增的错误码」：管理端认得 SIGN_IN_FAILED、原因不在列表里（解码那一半）
//       「管理端专用的方法和保留的 cid」：方法列表和保留的 cid 常量
//   - specs/claude-sign-in/spec.md：SIGN_IN_FAILED 的六个原因
//   - specs/vm-health/spec.md、specs/usage-report/spec.md、specs/session-idle-reclaim/spec.md：
//     agent.health、agent.usage、agent.setReclaim 的字段
//   - design.md 决策 9（方法表、错误码）、13（health 结果的形状）、14（usage）、15（setReclaim 的取值）
// 接口：packages/protocol/src/manager-methods.ts、errors.ts、close-codes.ts、codec.ts（decodeFromAgent）。
//
// 不在本文件的场景：
//   - 「原因不在列表里」的"后台显示授权失败"：第 11 组（管理后台）；
//   - 「管理端专用的方法和保留的 cid」的"cid 不对的管理端方法""管理端发来的方法"：第 9 组（中转端）；
//   - 同一需求的"使用端连接的 cid"：第 8 组（管理端网关）。
//
// 设计注释写明：这些方法的参数和结果里多余的字段都不通过（含嵌套对象），所以这里按"多余字段不通过"断言。
import { describe, it, expect } from 'vitest';
import {
  ERROR_CODES,
  MANAGER_METHODS,
  MAX_FRAME_BYTES,
  MAX_RECLAIM_MS,
  MAX_SIGN_IN_CODE_LENGTH,
  MAX_SIGN_IN_URL_LENGTH,
  QUOTA_ERRORS,
  RESERVED_CID,
  SIGN_IN_FAIL_REASONS,
  WS_CLOSE_CODES,
  decodeFromAgent,
  isManagerMethod,
  parseManagerParams,
  parseManagerResult,
  parseSignInFailedData,
} from '../../../src/index.ts';
import type { AgentHealth, AgentUsageDay, ManagerMethod, RawMessage } from '../../../src/index.ts';

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

function signInFailedFrame(data?: unknown): RawMessage {
  const error: Record<string, unknown> = { code: 'SIGN_IN_FAILED', message: 'sign in failed' };
  if (data !== undefined) error.data = data;
  return text({ ch: 'rpc', id: 'm1', error });
}

/** 解码一条 SIGN_IN_FAILED 响应，断言通过校验，返回 error.data。 */
function decodeSignInFailed(raw: RawMessage): unknown {
  const r = decodeFromAgent(raw);
  expect(r.kind).toBe('ok');
  if (r.kind !== 'ok') return undefined;
  const frame = r.frame as { ch: string; id: string; error?: { code: string; data?: unknown } };
  expect(frame.ch).toBe('rpc');
  expect(frame.id).toBe('m1');
  expect(frame.error?.code).toBe('SIGN_IN_FAILED');
  return frame.error?.data;
}

const EMPTY_PARAM_METHODS = [
  'agent.signIn.start',
  'agent.signIn.cancel',
  'agent.logout',
  'agent.health',
  'agent.usage',
] as const satisfies readonly ManagerMethod[];

const EMPTY_RESULT_METHODS = [
  'agent.signIn.submit',
  'agent.signIn.cancel',
  'agent.logout',
  'agent.setReclaim',
] as const satisfies readonly ManagerMethod[];

function okParams(method: ManagerMethod, params: unknown): boolean {
  return parseManagerParams(method, params).ok;
}

function okResult(method: ManagerMethod, result: unknown): boolean {
  return parseManagerResult(method, result).ok;
}

function validHealth(): AgentHealth {
  return {
    claudeVersion: '2.1.330 (Claude Code)',
    auth: {
      loggedIn: true,
      authMethod: 'claude.ai',
      email: 'user@example.invalid',
      orgId: '00000000-0000-0000-0000-000000000000',
      orgName: 'Example Org',
      subscriptionType: 'max',
      planTier: 'max_5x',
      loginExpiresAt: '2027-01-01T00:00:00.000Z',
    },
    disk: { totalBytes: 100_000_000_000, freeBytes: 40_000_000_000 },
    memory: { totalBytes: 8_000_000_000, availableBytes: 3_000_000_000 },
    connectors: ['claude.ai DeepSea Test Docs'],
    connectorsCheckedAt: '2026-12-24T00:00:00.000Z',
    quota: {
      fiveHour: { percent: 42, resetsAt: '2026-12-24T05:00:00.000Z' },
      sevenDay: { percent: 10, resetsAt: '2026-12-30T00:00:00.000Z' },
    },
    quotaError: null,
    quotaCheckedAt: '2026-12-24T00:00:00.000Z',
    agentVersion: null,
    lastUpgrade: null,
  };
}

function allNullHealth(): AgentHealth {
  return {
    claudeVersion: null,
    auth: null,
    disk: null,
    memory: null,
    connectors: null,
    connectorsCheckedAt: null,
    quota: null,
    quotaError: null,
    quotaCheckedAt: null,
    agentVersion: null,
    lastUpgrade: null,
  };
}

function validDay(): AgentUsageDay {
  return {
    day: '2026-12-24',
    model: 'claude-sonnet-x',
    inputTokens: 300,
    outputTokens: 50,
    cacheReadTokens: 1000,
    cacheWriteTokens: 0,
    costUsd: 0.0123,
  };
}

/** 深拷贝一个合法的 health 结果并按 mutate 改动。 */
function health(mutate: (h: Record<string, any>) => void): unknown {
  const h = structuredClone(validHealth()) as Record<string, any>;
  mutate(h);
  return h;
}

function usage(mutate: (d: Record<string, any>) => void): unknown {
  const d = structuredClone(validDay()) as Record<string, any>;
  mutate(d);
  return { days: [d] };
}

describe('wire-protocol / P2 新增的错误码', () => {
  it('ERROR_CODES 含 SIGN_IN_FAILED', () => {
    expect(ERROR_CODES).toContain('SIGN_IN_FAILED');
  });

  it('管理端认得 SIGN_IN_FAILED：响应通过校验，拿到错误码 SIGN_IN_FAILED 和原因 code_rejected', () => {
    const data = decodeSignInFailed(signInFailedFrame({ reason: 'code_rejected' }));
    expect(data).toEqual({ reason: 'code_rejected' });
    expect(parseSignInFailedData(data)).toEqual({ reason: 'code_rejected' });
  });

  it('原因正好是规格列出的六个', () => {
    expect([...SIGN_IN_FAIL_REASONS].sort()).toEqual(
      ['no_link', 'code_rejected', 'incomplete_code', 'timeout', 'not_started', 'cancelled'].sort(),
    );
  });

  it.each(['no_link', 'code_rejected', 'incomplete_code', 'timeout', 'not_started', 'cancelled'])(
    '原因 %s 原样拿到',
    (reason) => {
      const data = decodeSignInFailed(signInFailedFrame({ reason }));
      expect(parseSignInFailedData(data)).toEqual({ reason });
    },
  );

  describe('原因不在列表里（解码那一半）：错误码仍是 SIGN_IN_FAILED，原因按未知处理', () => {
    it.each<[string, unknown]>([
      ['reason 为 whatever', { reason: 'whatever' }],
      ['reason 为空串', { reason: '' }],
      ['data 缺失', undefined],
      ['data 为 null', null],
      ['data 是字符串', 'code_rejected'],
      ['data 是数组', ['code_rejected']],
      ['reason 是数字', { reason: 1 }],
      ['reason 是对象', { reason: { x: 'code_rejected' } }],
      ['reason 缺失', {}],
    ])('%s', (_name, data) => {
      const got = decodeSignInFailed(signInFailedFrame(data));
      expect(parseSignInFailedData(got)).toEqual({ reason: 'unknown' });
    });
  });
});

describe('wire-protocol / 管理端专用的方法和保留的 cid：常量', () => {
  it('保留的 cid 是 mgr', () => {
    expect(RESERVED_CID).toBe('mgr');
  });

  // p3b-vm-access 的 MODIFIED「管理端专用的方法和保留的 cid」加了升级的四个方法，共十一个
  it('MANAGER_METHODS 正好是规格列出的十一个', () => {
    expect([...MANAGER_METHODS].sort()).toEqual(
      [
        'agent.signIn.start',
        'agent.signIn.submit',
        'agent.signIn.cancel',
        'agent.logout',
        'agent.health',
        'agent.usage',
        'agent.setReclaim',
        'agent.upgrade.begin',
        'agent.upgrade.chunk',
        'agent.upgrade.commit',
        'agent.upgrade.abort',
      ].sort(),
    );
  });

  it.each([...MANAGER_METHODS])('isManagerMethod(%s) 为真', (m) => {
    expect(isManagerMethod(m)).toBe(true);
  });

  it.each<unknown>(['session.open', 'agent.nope', 'agent.', '', 1, null, undefined])(
    'isManagerMethod(%s) 为假',
    (m) => {
      expect(isManagerMethod(m)).toBe(false);
    },
  );
});

describe('wire-protocol / WebSocket 关闭码（决策 5）', () => {
  it('4000 被取代、4001 停用、4002 收回、4003 登录失效、4004 心跳超时', () => {
    expect(WS_CLOSE_CODES).toEqual({
      replaced: 4000,
      accountDisabled: 4001,
      vmReclaimed: 4002,
      loginInvalid: 4003,
      heartbeatTimeout: 4004,
    });
  });
});

describe('wire-protocol / 管理端专用方法的参数', () => {
  describe('空参数的方法', () => {
    it.each(EMPTY_PARAM_METHODS)('%s：{} 和 undefined 通过', (m) => {
      expect(okParams(m, {})).toBe(true);
      expect(okParams(m, undefined)).toBe(true);
    });

    it.each(EMPTY_PARAM_METHODS)('%s：带多余字段、null、数组、字符串不通过', (m) => {
      expect(okParams(m, { x: 1 })).toBe(false);
      expect(okParams(m, { code: 'a#b' })).toBe(false);
      expect(okParams(m, null)).toBe(false);
      expect(okParams(m, [])).toBe(false);
      expect(okParams(m, 'x')).toBe(false);
    });
  });

  describe('agent.signIn.submit', () => {
    const M = 'agent.signIn.submit';

    it('合法的 code 通过，拿到原样的 code', () => {
      const r = parseManagerParams(M, { code: 'AbCdEfGhIj#KlMnOpQrSt' });
      expect(r).toEqual({ ok: true, params: { code: 'AbCdEfGhIj#KlMnOpQrSt' } });
    });

    it('长度正好是 MAX_SIGN_IN_CODE_LENGTH 的通过，多一个字符的不通过', () => {
      expect(okParams(M, { code: 'a'.repeat(MAX_SIGN_IN_CODE_LENGTH) })).toBe(true);
      expect(okParams(M, { code: 'a'.repeat(MAX_SIGN_IN_CODE_LENGTH + 1) })).toBe(false);
    });

    it('空 code 不通过', () => {
      expect(okParams(M, { code: '' })).toBe(false);
    });

    it.each<[string, string]>([
      ['换行', 'AbCd#Ef\nGh'],
      ['结尾的换行', 'AbCd#EfGh\n'],
      ['回车', 'AbCd#Ef\rGh'],
      ['制表符', 'AbCd#Ef\tGh'],
      ['NUL', 'AbCd#Ef\u0000Gh'],
      ['ESC', 'AbCd#Ef\u001bGh'],
      ['DEL', 'AbCd#Ef\u007fGh'],
    ])('含控制字符（%s）的不通过', (_name, code) => {
      expect(okParams(M, { code })).toBe(false);
    });

    it('缺 code、code 不是字符串、带多余字段、空参数的不通过', () => {
      expect(okParams(M, {})).toBe(false);
      expect(okParams(M, undefined)).toBe(false);
      expect(okParams(M, { code: 123 })).toBe(false);
      expect(okParams(M, { code: null })).toBe(false);
      expect(okParams(M, { code: 'AbCd#Ef', extra: 1 })).toBe(false);
      expect(okParams(M, null)).toBe(false);
    });
  });

  describe('agent.setReclaim', () => {
    const M = 'agent.setReclaim';

    it('边界 0 和上限 MAX_RECLAIM_MS 通过', () => {
      expect(parseManagerParams(M, { idleMs: 0, unattendedMs: 0 })).toEqual({
        ok: true,
        params: { idleMs: 0, unattendedMs: 0 },
      });
      expect(okParams(M, { idleMs: MAX_RECLAIM_MS, unattendedMs: MAX_RECLAIM_MS })).toBe(true);
      expect(okParams(M, { idleMs: 300000, unattendedMs: 86400000 })).toBe(true);
    });

    it('MAX_RECLAIM_MS 是 2147483647', () => {
      expect(MAX_RECLAIM_MS).toBe(2147483647);
    });

    it.each<[string, unknown]>([
      ['-1', -1],
      ['上限+1', MAX_RECLAIM_MS + 1],
      ['小数', 1.5],
      ['字符串', '1000'],
      ['null', null],
      ['Infinity', Infinity],
      ['NaN', NaN],
    ])('idleMs 为 %s 的不通过', (_name, v) => {
      expect(okParams(M, { idleMs: v, unattendedMs: 0 })).toBe(false);
    });

    it.each<[string, unknown]>([
      ['-1', -1],
      ['上限+1', MAX_RECLAIM_MS + 1],
      ['小数', 1.5],
      ['字符串', '1000'],
      ['null', null],
      ['Infinity', Infinity],
      ['NaN', NaN],
    ])('unattendedMs 为 %s 的不通过', (_name, v) => {
      expect(okParams(M, { idleMs: 0, unattendedMs: v })).toBe(false);
    });

    it('缺字段、带多余字段、空参数的不通过', () => {
      expect(okParams(M, { idleMs: 0 })).toBe(false);
      expect(okParams(M, { unattendedMs: 0 })).toBe(false);
      expect(okParams(M, {})).toBe(false);
      expect(okParams(M, undefined)).toBe(false);
      expect(okParams(M, { idleMs: 0, unattendedMs: 0, extra: 1 })).toBe(false);
      expect(okParams(M, null)).toBe(false);
    });
  });
});

describe('wire-protocol / 管理端专用方法的结果', () => {
  describe('结果为 {} 的方法', () => {
    it.each(EMPTY_RESULT_METHODS)('%s：{} 通过', (m) => {
      expect(parseManagerResult(m, {})).toEqual({ ok: true, result: {} });
    });

    it.each(EMPTY_RESULT_METHODS)('%s：带多余字段、null、数组、字符串不通过', (m) => {
      expect(okResult(m, { x: 1 })).toBe(false);
      expect(okResult(m, null)).toBe(false);
      expect(okResult(m, [])).toBe(false);
      expect(okResult(m, 'ok')).toBe(false);
    });
  });

  describe('agent.signIn.start：{url}', () => {
    const M = 'agent.signIn.start';
    const URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y';

    it('合法的 url 通过，拿到原样的 url', () => {
      expect(parseManagerResult(M, { url: URL })).toEqual({ ok: true, result: { url: URL } });
    });

    it('长度正好是 MAX_SIGN_IN_URL_LENGTH 的通过，多一个字符的不通过', () => {
      const base = 'https://claude.ai/oauth/authorize?x=';
      expect(okResult(M, { url: base + 'a'.repeat(MAX_SIGN_IN_URL_LENGTH - base.length) })).toBe(true);
      expect(okResult(M, { url: base + 'a'.repeat(MAX_SIGN_IN_URL_LENGTH - base.length + 1) })).toBe(false);
    });

    it('空 url、缺 url、url 不是字符串、带多余字段、{} 的不通过', () => {
      expect(okResult(M, { url: '' })).toBe(false);
      expect(okResult(M, {})).toBe(false);
      expect(okResult(M, { url: 1 })).toBe(false);
      expect(okResult(M, { url: null })).toBe(false);
      expect(okResult(M, { url: URL, extra: 1 })).toBe(false);
      expect(okResult(M, null)).toBe(false);
    });
  });

  describe('agent.health', () => {
    const M = 'agent.health';

    it('完整的健康信息通过，拿到原样的结果', () => {
      expect(parseManagerResult(M, validHealth())).toEqual({ ok: true, result: validHealth() });
    });

    it('每一项都是 null 的通过', () => {
      expect(okResult(M, allNullHealth())).toBe(true);
    });

    it.each(Object.keys(validHealth()))('只有 %s 为 null、其余照常的通过', (key) => {
      expect(okResult(M, health((h) => (h[key] = null)))).toBe(true);
    });

    it('没登录时 auth 的账号字段为 null，loggedIn 为 false，通过', () => {
      const r = health((h) => {
        h.auth = {
          loggedIn: false,
          authMethod: null,
          email: null,
          orgId: null,
          orgName: null,
          subscriptionType: null,
          planTier: null,
          loginExpiresAt: null,
        };
      });
      expect(okResult(M, r)).toBe(true);
    });

    it.each([...QUOTA_ERRORS])('quotaError 为 %s、quota 为 null 的通过', (e) => {
      expect(QUOTA_ERRORS).toEqual(['unauthorized', 'no_credentials', 'network', 'bad_response']);
      expect(
        okResult(
          M,
          health((h) => {
            h.quota = null;
            h.quotaError = e;
          }),
        ),
      ).toBe(true);
    });

    it('额度百分比可以超过 100，重置时间可以是 null', () => {
      const r = health((h) => {
        h.quota.fiveHour = { percent: 120, resetsAt: null };
        h.quota.sevenDay = { percent: 0, resetsAt: null };
      });
      expect(okResult(M, r)).toBe(true);
    });

    it('连接器列表可以是空数组', () => {
      expect(okResult(M, health((h) => (h.connectors = [])))).toBe(true);
    });

    it.each(Object.keys(validHealth()))('缺顶层字段 %s 的不通过', (key) => {
      expect(okResult(M, health((h) => delete h[key]))).toBe(false);
    });

    it.each<[string, (h: Record<string, any>) => void]>([
      ['顶层多余字段', (h) => (h.extra = 1)],
      ['auth 里多余字段', (h) => (h.auth.extra = 1)],
      ['disk 里多余字段', (h) => (h.disk.extra = 1)],
      ['memory 里多余字段', (h) => (h.memory.extra = 1)],
      ['quota 里多余字段', (h) => (h.quota.extra = 1)],
      ['额度窗口里多余字段', (h) => (h.quota.fiveHour.extra = 1)],
    ])('%s 的不通过', (_name, mutate) => {
      expect(okResult(M, health(mutate))).toBe(false);
    });

    it.each<[string, (h: Record<string, any>) => void]>([
      ['quotaError 不在 QUOTA_ERRORS 里', (h) => (h.quotaError = 'other')],
      ['quotaError 是数字', (h) => (h.quotaError = 401)],
      ['connectors 含数字', (h) => (h.connectors = ['claude.ai DeepSea Test Docs', 1])],
      ['connectors 含 null', (h) => (h.connectors = [null])],
      ['connectors 是字符串', (h) => (h.connectors = 'claude.ai DeepSea Test Docs')],
      ['connectors 是对象', (h) => (h.connectors = { 0: 'claude.ai DeepSea Test Docs' })],
      ['claudeVersion 是数字', (h) => (h.claudeVersion = 2)],
      ['connectorsCheckedAt 是数字', (h) => (h.connectorsCheckedAt = 0)],
      ['quotaCheckedAt 是数字', (h) => (h.quotaCheckedAt = 0)],
      ['auth.loggedIn 是字符串', (h) => (h.auth.loggedIn = 'true')],
      ['auth.loggedIn 是 null', (h) => (h.auth.loggedIn = null)],
      ['auth.loggedIn 缺失', (h) => delete h.auth.loggedIn],
      ['auth.email 缺失', (h) => delete h.auth.email],
      ['auth.email 是数字', (h) => (h.auth.email = 1)],
      ['auth.loginExpiresAt 是数字', (h) => (h.auth.loginExpiresAt = 0)],
      ['auth 是字符串', (h) => (h.auth = 'logged in')],
      ['disk.totalBytes 是字符串', (h) => (h.disk.totalBytes = '1')],
      ['disk.freeBytes 缺失', (h) => delete h.disk.freeBytes],
      ['memory.availableBytes 是字符串', (h) => (h.memory.availableBytes = '1')],
      ['memory.totalBytes 缺失', (h) => delete h.memory.totalBytes],
      ['quota 缺 sevenDay', (h) => delete h.quota.sevenDay],
      ['quota.fiveHour 为 null', (h) => (h.quota.fiveHour = null)],
      ['额度百分比小于 0', (h) => (h.quota.fiveHour.percent = -1)],
      ['额度百分比是字符串', (h) => (h.quota.fiveHour.percent = '42')],
      ['额度窗口缺 resetsAt', (h) => delete h.quota.sevenDay.resetsAt],
      ['resetsAt 是数字', (h) => (h.quota.sevenDay.resetsAt = 0)],
    ])('%s 的不通过', (_name, mutate) => {
      expect(okResult(M, health(mutate))).toBe(false);
    });

    it('null、数组、{} 的不通过', () => {
      expect(okResult(M, null)).toBe(false);
      expect(okResult(M, [])).toBe(false);
      expect(okResult(M, {})).toBe(false);
    });
  });

  describe('agent.usage：{days:[...]}', () => {
    const M = 'agent.usage';

    it('合法的结果通过，拿到原样的结果', () => {
      const r = { days: [validDay(), { ...validDay(), model: 'claude-haiku-x', costUsd: null }] };
      expect(parseManagerResult(M, r)).toEqual({ ok: true, result: r });
    });

    it('days 为空数组的通过', () => {
      expect(okResult(M, { days: [] })).toBe(true);
    });

    it('costUsd 为 null（价格表里没有的模型）、token 数为 0 的通过', () => {
      const r = usage((d) => {
        d.costUsd = null;
        d.inputTokens = 0;
        d.outputTokens = 0;
        d.cacheReadTokens = 0;
        d.cacheWriteTokens = 0;
      });
      expect(okResult(M, r)).toBe(true);
    });

    it.each(['2026-1-05', '2026/01/05', '2026-01-05T00:00:00Z', '20260105', '', 'today'])(
      'day 为 %s 的不通过',
      (day) => {
        expect(okResult(M, usage((d) => (d.day = day)))).toBe(false);
      },
    );

    it.each(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'])(
      '%s 为负数、小数、字符串、null 或缺失的不通过',
      (key) => {
        expect(okResult(M, usage((d) => (d[key] = -1)))).toBe(false);
        expect(okResult(M, usage((d) => (d[key] = 1.5)))).toBe(false);
        expect(okResult(M, usage((d) => (d[key] = '1')))).toBe(false);
        expect(okResult(M, usage((d) => (d[key] = null)))).toBe(false);
        expect(okResult(M, usage((d) => delete d[key]))).toBe(false);
      },
    );

    it.each<[string, (d: Record<string, any>) => void]>([
      ['costUsd 是字符串', (d) => (d.costUsd = '0.01')],
      ['costUsd 缺失', (d) => delete d.costUsd],
      ['day 是数字', (d) => (d.day = 20261224)],
      ['day 缺失', (d) => delete d.day],
      ['model 缺失', (d) => delete d.model],
      ['model 是数字', (d) => (d.model = 1)],
      ['一行里多余字段', (d) => (d.extra = 1)],
    ])('%s 的不通过', (_name, mutate) => {
      expect(okResult(M, usage(mutate))).toBe(false);
    });

    it('days 缺失、days 不是数组、days 里有 null、顶层多余字段的不通过', () => {
      expect(okResult(M, {})).toBe(false);
      expect(okResult(M, { days: validDay() })).toBe(false);
      expect(okResult(M, { days: null })).toBe(false);
      expect(okResult(M, { days: [validDay(), null] })).toBe(false);
      expect(okResult(M, { days: [], extra: 1 })).toBe(false);
      expect(okResult(M, null)).toBe(false);
    });
  });
});

describe('wire-protocol / 管理端专用方法结果里的数组：帧上限内塞满非法元素也很快拒绝', () => {
  // 照项目规则：新 schema 要用"帧上限内塞满非法元素"测解码耗时。先断言构造出的结果接近帧上限。
  const LIMIT_MS = 2000;

  function assertNearFrameLimit(result: unknown): void {
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    expect(bytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(bytes).toBeGreaterThan(MAX_FRAME_BYTES * 0.9);
  }

  it('agent.health 的 connectors 全是数字，2 秒内返回不通过', () => {
    const base = allNullHealth();
    const overhead = Buffer.byteLength(JSON.stringify({ ...base, connectors: [] }), 'utf8');
    // 每个元素 "0," 占 2 字节
    const n = Math.floor((MAX_FRAME_BYTES - overhead) / 2);
    const result = { ...base, connectors: new Array<number>(n).fill(0) };
    assertNearFrameLimit(result);

    const t0 = performance.now();
    const r = parseManagerResult('agent.health', result);
    const elapsed = performance.now() - t0;
    expect(r.ok).toBe(false);
    expect(elapsed).toBeLessThan(LIMIT_MS);
  });

  it('agent.usage 的 days 全是 null，2 秒内返回不通过', () => {
    const overhead = Buffer.byteLength(JSON.stringify({ days: [] }), 'utf8');
    // 每个元素 "null," 占 5 字节
    const n = Math.floor((MAX_FRAME_BYTES - overhead) / 5);
    const result = { days: new Array<null>(n).fill(null) };
    assertNearFrameLimit(result);

    const t0 = performance.now();
    const r = parseManagerResult('agent.usage', result);
    const elapsed = performance.now() - t0;
    expect(r.ok).toBe(false);
    expect(elapsed).toBeLessThan(LIMIT_MS);
  });
});
