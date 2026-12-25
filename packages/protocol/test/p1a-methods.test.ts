// P1a 新方法和新字段的参数、结果校验（p1a-session-interaction design.md 决策 6、8；任务 3.3）。
import { describe, expect, it } from 'vitest';
import {
  decodeFromClient,
  EFFORT_LEVELS,
  isMethod,
  MAX_FRAME_BYTES,
  MAX_TASK_ID_LENGTH,
  parseParams,
  parseResult,
  PERMISSION_MODES,
} from '../src/index.ts';
import type { Method } from '../src/index.ts';

const UUID = '0bc7bd41-0935-4050-906d-a5142bbae68e';

function ok(method: Method, params: unknown): unknown {
  const r = parseParams(method, params);
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.params;
}

function bad(method: Method, params: unknown): void {
  const r = parseParams(method, params);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
}

describe('METHODS 里有 P1a 的新方法', () => {
  it.each(['session.answer', 'session.setModel', 'session.setEffort', 'session.setPermissionMode', 'session.stopTask'])('%s', (m) => {
    expect(isMethod(m)).toBe(true);
  });
});

describe('session.open 的新参数', () => {
  it('不带参数和带全部参数都合法', () => {
    expect(ok('session.open', {})).toEqual({});
    expect(ok('session.open', { cwd: '/w', model: 'haiku', permissionMode: 'plan', effort: 'low', resume: UUID })).toEqual({
      cwd: '/w',
      model: 'haiku',
      permissionMode: 'plan',
      effort: 'low',
      resume: UUID,
    });
  });

  it.each(PERMISSION_MODES)('权限模式 %s 合法', (mode) => {
    expect(ok('session.open', { permissionMode: mode })).toEqual({ permissionMode: mode });
  });

  it.each(EFFORT_LEVELS)('effort %s 合法', (effort) => {
    expect(ok('session.open', { effort })).toEqual({ effort });
  });

  it('resume 大写的 UUID 也认', () => {
    expect(ok('session.open', { resume: UUID.toUpperCase() })).toEqual({ resume: UUID.toUpperCase() });
  });

  it.each([
    ['权限模式不在取值里', { permissionMode: 'yolo' }],
    ['权限模式大小写不对', { permissionMode: 'Auto' }],
    ['effort 不在取值里', { effort: 'extreme' }],
    ['effort 为 null（open 不接受 null）', { effort: null }],
    ['resume 不是 UUID', { resume: 'not-a-uuid' }],
    ['resume 少一位', { resume: UUID.slice(0, -1) }],
    ['resume 带路径', { resume: `../${UUID}` }],
    ['resume 不是字符串', { resume: 1 }],
  ])('%s：BAD_REQUEST', (_name, params) => {
    bad('session.open', params);
  });

  it('多余字段被去掉', () => {
    expect(ok('session.open', { permissionMode: 'default', extra: 1 })).toEqual({ permissionMode: 'default' });
  });
});

describe('session.answer', () => {
  const base = { sid: 's1', requestId: 'r-1' };

  it('允许：只有 behavior', () => {
    expect(ok('session.answer', { ...base, response: { behavior: 'allow' } })).toEqual({ ...base, response: { behavior: 'allow' } });
  });

  it('允许：updatedInput 和 updatedPermissions 的内容原样保留', () => {
    const response = {
      behavior: 'allow',
      updatedInput: { questions: [{ question: 'Which?' }], answers: { 'Which?': 'blue' }, nested: { a: [1, 2] } },
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, { type: 'addRules', rules: [], extra: true }],
    };
    expect(ok('session.answer', { ...base, response })).toEqual({ ...base, response });
  });

  it('拒绝：message 和 interrupt', () => {
    const response = { behavior: 'deny', message: 'denied by user', interrupt: true };
    expect(ok('session.answer', { ...base, response })).toEqual({ ...base, response });
    expect(ok('session.answer', { ...base, response: { behavior: 'deny', message: '' } })).toEqual({
      ...base,
      response: { behavior: 'deny', message: '' },
    });
  });

  it('回答和参数里多余的字段被去掉', () => {
    expect(ok('session.answer', { ...base, extra: 1, response: { behavior: 'allow', toolUseID: 'x', decisionClassification: 'y' } })).toEqual({
      ...base,
      response: { behavior: 'allow' },
    });
    expect(ok('session.answer', { ...base, response: { behavior: 'deny', message: 'm', updatedInput: {} } })).toEqual({
      ...base,
      response: { behavior: 'deny', message: 'm' },
    });
  });

  it.each([
    ['缺 sid', { requestId: 'r', response: { behavior: 'allow' } }],
    ['缺 requestId', { sid: 's', response: { behavior: 'allow' } }],
    ['缺 response', { sid: 's', requestId: 'r' }],
    ['requestId 不是合法 ID', { sid: 's', requestId: '../x', response: { behavior: 'allow' } }],
    ['behavior 不对', { ...base, response: { behavior: 'ask' } }],
    ['response 不是对象', { ...base, response: 'allow' }],
    ['拒绝没带 message', { ...base, response: { behavior: 'deny' } }],
    ['拒绝的 message 不是字符串', { ...base, response: { behavior: 'deny', message: 1 } }],
    ['interrupt 不是布尔值', { ...base, response: { behavior: 'deny', message: 'm', interrupt: 'yes' } }],
    ['updatedInput 不是对象', { ...base, response: { behavior: 'allow', updatedInput: [1] } }],
    ['updatedInput 为 null', { ...base, response: { behavior: 'allow', updatedInput: null } }],
    ['updatedPermissions 不是数组', { ...base, response: { behavior: 'allow', updatedPermissions: { type: 'setMode' } } }],
    ['updatedPermissions 的元素没有 type', { ...base, response: { behavior: 'allow', updatedPermissions: [{ mode: 'plan' }] } }],
    ['updatedPermissions 的 type 不是字符串', { ...base, response: { behavior: 'allow', updatedPermissions: [{ type: 1 }] } }],
    ['updatedPermissions 的元素不是对象', { ...base, response: { behavior: 'allow', updatedPermissions: ['setMode'] } }],
  ])('%s：BAD_REQUEST', (_name, params) => {
    bad('session.answer', params);
  });
});

describe('session.answer 的数组字段遇到第一个不合格的元素就停', () => {
  const answerWith = (perms: string) =>
    `{"ch":"rpc","id":"r1","method":"session.answer","params":{"sid":"s1","requestId":"q1","response":{"behavior":"allow","updatedPermissions":${perms}}}}`;

  // 和 codec.test.ts 里 session.send 的同类测试一样：只给参数校验计时，元素个数取帧上限内能放下的个数，上限 1000 ms。
  it.each(['1', '{}', '[]', '{"type":1}'])('上限内塞满非法元素 %s 的 updatedPermissions 很快回 BAD_REQUEST', (item) => {
    const n = Math.floor((MAX_FRAME_BYTES - answerWith('[]').length) / (item.length + 1));
    expect(answerWith('[]').length + n * (item.length + 1) - 1).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const params = { sid: 's1', requestId: 'q1', response: { behavior: 'allow', updatedPermissions: Array(n).fill(JSON.parse(item)) } };
    const start = performance.now();
    const r = parseParams('session.answer', params);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
  });

  it('经 decodeFromClient 的帧同样回 BAD_REQUEST', () => {
    const r = decodeFromClient({ data: answerWith(`[${Array(1000).fill('1').join(',')}]`), binary: false });
    expect(r.kind).toBe('reply');
    if (r.kind === 'reply') expect(r.error?.code).toBe('BAD_REQUEST');
  });
});

describe('控制指令的参数', () => {
  it('session.setModel：带或不带 model', () => {
    expect(ok('session.setModel', { sid: 's', model: 'sonnet' })).toEqual({ sid: 's', model: 'sonnet' });
    expect(ok('session.setModel', { sid: 's', extra: 1 })).toEqual({ sid: 's' });
    bad('session.setModel', { model: 'sonnet' });
    bad('session.setModel', { sid: 's', model: '' });
    bad('session.setModel', { sid: 's', model: 'a\0b' });
    bad('session.setModel', { sid: 's', model: null });
  });

  it('session.setEffort：取值或 null，不能省略', () => {
    for (const effort of EFFORT_LEVELS) expect(ok('session.setEffort', { sid: 's', effort })).toEqual({ sid: 's', effort });
    expect(ok('session.setEffort', { sid: 's', effort: null, extra: 1 })).toEqual({ sid: 's', effort: null });
    bad('session.setEffort', { sid: 's' });
    bad('session.setEffort', { sid: 's', effort: 'extreme' });
    bad('session.setEffort', { sid: 's', effort: 3 });
    bad('session.setEffort', { effort: 'low' });
  });

  it('session.setPermissionMode：取值和 open 的相同', () => {
    for (const mode of PERMISSION_MODES) expect(ok('session.setPermissionMode', { sid: 's', mode })).toEqual({ sid: 's', mode });
    bad('session.setPermissionMode', { sid: 's' });
    bad('session.setPermissionMode', { sid: 's', mode: 'yolo' });
    bad('session.setPermissionMode', { mode: 'plan' });
    expect(ok('session.setPermissionMode', { sid: 's', mode: 'plan', extra: 1 })).toEqual({ sid: 's', mode: 'plan' });
  });

  it('session.stopTask：非空、不含 NUL、最长 256 个字符', () => {
    expect(ok('session.stopTask', { sid: 's', taskId: 'b9h7irey1' })).toEqual({ sid: 's', taskId: 'b9h7irey1' });
    expect(ok('session.stopTask', { sid: 's', taskId: 'x'.repeat(MAX_TASK_ID_LENGTH), extra: 1 })).toEqual({
      sid: 's',
      taskId: 'x'.repeat(MAX_TASK_ID_LENGTH),
    });
    bad('session.stopTask', { sid: 's', taskId: 'x'.repeat(MAX_TASK_ID_LENGTH + 1) });
    bad('session.stopTask', { sid: 's', taskId: '' });
    bad('session.stopTask', { sid: 's', taskId: 'a\0b' });
    bad('session.stopTask', { sid: 's' });
    bad('session.stopTask', { taskId: 't' });
  });
});

describe('结果', () => {
  it('session.open 的结果带 claudeSessionId 和 attached', () => {
    expect(parseResult('session.open', { sid: 's', claudeSessionId: UUID, attached: false })).toEqual({
      ok: true,
      result: { sid: 's', claudeSessionId: UUID, attached: false },
    });
    expect(parseResult('session.open', { sid: 's' }).ok).toBe(false);
    expect(parseResult('session.open', { sid: 's', claudeSessionId: 'x', attached: false }).ok).toBe(false);
    expect(parseResult('session.open', { sid: 's', claudeSessionId: UUID, attached: 'no' }).ok).toBe(false);
  });

  it('session.list 的每项带 claudeSessionId、pending，状态可以是 dormant', () => {
    const item = { sid: 's', state: 'dormant', lastSeq: 3, claudeSessionId: UUID, pending: 1, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 };
    expect(parseResult('session.list', { sessions: [item] })).toEqual({ ok: true, result: { sessions: [item] } });
    expect(parseResult('session.list', { sessions: [{ ...item, state: 'sleeping' }] }).ok).toBe(false);
    expect(parseResult('session.list', { sessions: [{ ...item, pending: -1 }] }).ok).toBe(false);
    expect(parseResult('session.list', { sessions: [{ ...item, pending: 1.5 }] }).ok).toBe(false);
    const { claudeSessionId: _c, ...noId } = item;
    expect(parseResult('session.list', { sessions: [noId] }).ok).toBe(false);
  });

  it.each(['session.answer', 'session.setModel', 'session.setEffort', 'session.setPermissionMode', 'session.stopTask'] as const)(
    '%s 的结果是 {}，多余字段去掉',
    (m) => {
      expect(parseResult(m, {})).toEqual({ ok: true, result: {} });
      expect(parseResult(m, { x: 1 })).toEqual({ ok: true, result: {} });
    },
  );
});
