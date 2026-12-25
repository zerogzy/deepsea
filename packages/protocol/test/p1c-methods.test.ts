// P1c session.open 新参数的校验细节（p1c design.md 决策 6「参数校验」、决策 7；任务 4.3）。
// 规格里的场景在 scenarios/agent-session/open-params.test.ts，这里补实现细节和解码耗时。
import { describe, expect, it } from 'vitest';
import { decodeFromClient, MAX_DISABLED_ENTRIES, MAX_FRAME_BYTES, normalizeMcpServerName, parseParams, parseResult } from '../src/index.ts';

const UUID = '0bc7bd41-0935-4050-906d-a5142bbae68e';

function badRequest(params: unknown): void {
  const r = parseParams('session.open', params);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
}

describe('session.open 的禁用列表遇到第一个不合格的元素就停', () => {
  const openWith = (field: string, list: string) => `{"ch":"rpc","id":"r1","method":"session.open","params":{"${field}":${list}}}`;

  // 和 p1a-methods.test.ts 的同类测试一样：只给参数校验计时，元素个数取帧上限内能放下的个数，上限 1000 ms。
  for (const field of ['disabledSkills', 'disabledMcpServers']) {
    it.each(['1', '{}', '[]', '""', '"::"'])(`上限内塞满非法元素 %s 的 ${field} 很快回 BAD_REQUEST`, (item) => {
      const n = Math.floor((MAX_FRAME_BYTES - openWith(field, '[]').length) / (item.length + 1));
      expect(openWith(field, '[]').length + n * (item.length + 1) - 1).toBeLessThanOrEqual(MAX_FRAME_BYTES);
      const start = performance.now();
      const r = parseParams('session.open', { [field]: Array(n).fill(JSON.parse(item)) });
      expect(performance.now() - start).toBeLessThan(1000);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
    });

    it(`项数不超上限、每项都是帧上限内最长的非法名字的 ${field} 很快回 BAD_REQUEST`, () => {
      const name = 'a'.repeat(Math.floor(MAX_FRAME_BYTES / MAX_DISABLED_ENTRIES) - 4);
      const start = performance.now();
      badRequest({ [field]: Array(MAX_DISABLED_ENTRIES).fill(name) });
      expect(performance.now() - start).toBeLessThan(1000);
    });

    it(`经 decodeFromClient 的帧同样回 BAD_REQUEST（${field}）`, () => {
      const r = decodeFromClient({ data: openWith(field, `[${Array(1000).fill('1').join(',')}]`), binary: false });
      expect(r.kind).toBe('reply');
      if (r.kind === 'reply') expect(r.error?.code).toBe('BAD_REQUEST');
    });
  }

  it('接近帧上限的超长附加系统提示很快回 BAD_REQUEST', () => {
    const start = performance.now();
    badRequest({ appendSystemPrompt: '字'.repeat(Math.floor(MAX_FRAME_BYTES / 3) - 100) });
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('session.open 新参数的其他细节', () => {
  it('附加系统提示含落单的代理项：BAD_REQUEST（编码成 UTF-8 时会被换掉）', () => {
    badRequest({ appendSystemPrompt: 'a\ud800b' });
    badRequest({ appendSystemPrompt: '\udc00' });
  });

  it('附加系统提示含完整的代理对：可以', () => {
    expect(parseParams('session.open', { appendSystemPrompt: '😀' }).ok).toBe(true);
  });

  it('forkAt 和 resume 一起带：通过，原样返回', () => {
    const r = parseParams('session.open', { resume: UUID, forkAt: UUID.toUpperCase(), extra: 1 });
    expect(r).toEqual({ ok: true, params: { resume: UUID, forkAt: UUID.toUpperCase() } });
  });

  it('BAD_REQUEST 的错误信息只带字段路径，不回显收到的值', () => {
    const r = parseParams('session.open', { disabledMcpServers: ['deepsea-secret-name\n'] });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.message).not.toContain('deepsea-secret-name');
      expect(r.error.message).toContain('disabledMcpServers');
    }
  });
});

describe('normalizeMcpServerName', () => {
  it('BMP 以外的字符按 UTF-16 码元各换成一个 _，结果含 __，返回 null', () => {
    expect(normalizeMcpServerName('a😀b')).toBeNull();
  });

  it('其他字符各换成一个 _', () => {
    expect(normalizeMcpServerName('a.b c')).toBe('a_b_c');
    expect(normalizeMcpServerName('数据库x')).toBeNull();
    expect(normalizeMcpServerName('x数据库')).toBeNull();
    expect(normalizeMcpServerName('A-1_b')).toBe('A-1_b');
  });
});

describe('session.list 和 session.pendingRequests 的结果（p1c design.md 决策 7）', () => {
  const item = {
    sid: 's1',
    state: 'idle',
    lastSeq: 0,
    claudeSessionId: UUID,
    pending: 0,
    cwd: '/home/deepsea-test',
    model: 'haiku',
    effort: 'low',
    permissionMode: 'acceptEdits',
    backgroundTasks: 2,
  };
  const request = {
    type: 'control_request',
    request_id: 'q1',
    request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'toolu_1' },
  };

  it('session.list 的新字段：合法值通过，原样返回', () => {
    expect(parseResult('session.list', { sessions: [item] })).toEqual({ ok: true, result: { sessions: [item] } });
    expect(parseResult('session.list', { sessions: [{ ...item, model: null, effort: null }] }).ok).toBe(true);
  });

  it.each([
    ['cwd 为空', { cwd: '' }],
    ['model 不是字符串', { model: 1 }],
    ['effort 不在取值里', { effort: 'huge' }],
    ['permissionMode 不在取值里', { permissionMode: 'yolo' }],
    ['backgroundTasks 为负', { backgroundTasks: -1 }],
    ['backgroundTasks 不是整数', { backgroundTasks: 0.5 }],
  ])('session.list 的一项 %s：不通过', (_name, patch) => {
    expect(parseResult('session.list', { sessions: [{ ...item, ...patch }] }).ok).toBe(false);
  });

  it('session.list 缺新字段的一项不通过', () => {
    const { backgroundTasks: _b, ...old } = item;
    expect(parseResult('session.list', { sessions: [old] }).ok).toBe(false);
  });

  it('session.pendingRequests：合法项通过；可选字段原样保留，多余字段去掉', () => {
    const full = {
      ...request,
      request: { ...request.request, permission_suggestions: [{ type: 'addRules' }], decision_reason: 'r', blocked_path: '/x' },
    };
    expect(parseResult('session.pendingRequests', { requests: [full] })).toEqual({ ok: true, result: { requests: [full] } });
    expect(parseResult('session.pendingRequests', { requests: [{ ...request, extra: 1 }] })).toEqual({ ok: true, result: { requests: [request] } });
    expect(parseResult('session.pendingRequests', { requests: [] })).toEqual({ ok: true, result: { requests: [] } });
  });

  it.each([
    ['type 不对', { type: 'control_response' }],
    ['request_id 不合法', { request_id: 'a/b' }],
    ['subtype 不对', { request: { ...request.request, subtype: 'interrupt' } }],
    ['input 不是对象', { request: { ...request.request, input: [] } }],
    ['permission_suggestions 不是数组', { request: { ...request.request, permission_suggestions: {} } }],
  ])('session.pendingRequests 的一项 %s：不通过', (_name, patch) => {
    expect(parseResult('session.pendingRequests', { requests: [{ ...request, ...patch }] }).ok).toBe(false);
  });

  // 和参数的同类测试一样：帧上限内塞满非法元素，解码 1000 ms 内拒绝（lessons「failFastArray」）
  it.each([['session.list', 'sessions'], ['session.pendingRequests', 'requests']] as const)('%s 的结果帧上限内塞满非法元素很快不通过', (method, key) => {
    const n = Math.floor(MAX_FRAME_BYTES / 3);
    const start = performance.now();
    const r = parseResult(method, { [key]: Array(n).fill(1) });
    expect(performance.now() - start).toBeLessThan(1000);
    expect(r.ok).toBe(false);
  });
});
