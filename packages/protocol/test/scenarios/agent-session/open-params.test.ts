// 场景测试：agent-session / session.open 新参数的校验
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md「附加系统提示 / 附加系统提示不合法」
// 「按对话禁用 Skill / Skill 名不合法」「按对话禁用 MCP 服务器 / 服务器名不合法」「分叉对话 / 分叉参数不合法」
// 以及这几条需求正文里的取值约束；design.md 决策 6「参数校验」（MCP 名的规范化 normalizeMcpServerName 放在 protocol）、
// 决策 7（MethodSpec['session.open'] 的新参数、常量）。
// 接口：parseParams（返回 BAD_REQUEST）、decodeFromClient / decodeAtAgent（对参数不合法的请求回复错误、不执行）、
// normalizeMcpServerName、MAX_APPEND_SYSTEM_PROMPT_BYTES、MAX_DISABLED_ENTRIES、MAX_DISABLED_NAME_LENGTH。
//
// 本层只管参数本身合不合法；"不启动 claude 进程"在 agent/test/scenarios/agent-session/ 的场景测试里断言。
// disabledMcpServers 交给中转端的是规范化之前的名字（MethodSpec 注释），parseParams 不改写它们。
import { describe, expect, it } from 'vitest';
import {
  MAX_APPEND_SYSTEM_PROMPT_BYTES,
  MAX_DISABLED_ENTRIES,
  MAX_DISABLED_NAME_LENGTH,
  decodeAtAgent,
  decodeFromClient,
  normalizeMcpServerName,
  parseParams,
} from '../../../src/index.ts';
import type { DecodeResult, RawMessage } from '../../../src/index.ts';

const UUID = '0bc7bd41-0935-4050-906d-a5142bbae68e';
const UUID2 = '6f1c2e3a-8b4d-4c5e-9f60-718293a4b5c6';

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

function expectReply(r: DecodeResult<unknown>, id: string): void {
  expect(r.kind).toBe('reply');
  if (r.kind === 'reply') {
    expect(r.id).toBe(id);
    expect(r.error.code).toBe('BAD_REQUEST');
  }
}

/** 参数不合法：parseParams 返回 BAD_REQUEST；使用端发来的和中转端收到的 session.open 都回复 BAD_REQUEST。 */
function expectBad(params: unknown): void {
  const r = parseParams('session.open', params);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
  expectReply(decodeFromClient(text({ ch: 'rpc', id: 'r1', method: 'session.open', params })), 'r1');
  expectReply(decodeAtAgent(text({ ch: 'rpc', id: 'm-1', cid: 'conn-1', method: 'session.open', params })), 'm-1');
}

/** 参数合法：parseParams 通过，返回解析后的参数。 */
function expectOk(params: unknown): unknown {
  const r = parseParams('session.open', params);
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.params;
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

describe('agent-session / 附加系统提示 / 附加系统提示不合法', () => {
  it('前提：常量和规格一致（32768 字节）', () => {
    expect(MAX_APPEND_SYSTEM_PROMPT_BYTES).toBe(32768);
  });

  it.each([
    ['按 UTF-8 超过 32768 字节（ASCII，32769 字节）', 'a'.repeat(MAX_APPEND_SYSTEM_PROMPT_BYTES + 1)],
    // 「中」3 字节：10923 个字符 = 32769 字节，字符数远小于 32768
    ['按 UTF-8 超过 32768 字节（多字节字符，字符数不到 32768）', '中'.repeat(10923)],
    // 4 字节字符（UTF-16 里是 2 个码元）
    ['按 UTF-8 超过 32768 字节（4 字节字符）', '😀'.repeat(8193)],
    ['含 NUL 字符', '请用中文\u0000回答'],
    ['只有一个 NUL', '\u0000'],
  ])('appendSystemPrompt %s：BAD_REQUEST', (_label, value) => {
    expectBad({ appendSystemPrompt: value });
  });

  it('前提：多字节用例的字节数确实超过上限、字符数没有', () => {
    expect(utf8Bytes('中'.repeat(10923))).toBe(32769);
    expect('中'.repeat(10923).length).toBeLessThan(MAX_APPEND_SYSTEM_PROMPT_BYTES);
    expect(utf8Bytes('😀'.repeat(8193))).toBe(32772);
  });

  it.each([
    ['数字', 1],
    ['布尔值', true],
    ['null', null],
    ['数组', ['请用中文回答']],
    ['对象', { text: '请用中文回答' }],
  ])('appendSystemPrompt 不是字符串（%s）：BAD_REQUEST', (_label, value) => {
    expectBad({ appendSystemPrompt: value });
  });

  it('正好 32768 字节（ASCII）合法，原样保留', () => {
    const v = 'a'.repeat(MAX_APPEND_SYSTEM_PROMPT_BYTES);
    expect(expectOk({ appendSystemPrompt: v })).toEqual({ appendSystemPrompt: v });
  });

  it('正好 32768 字节（多字节字符）合法', () => {
    // 10922 个「中」= 32766 字节，再加 2 个 ASCII
    const v = `${'中'.repeat(10922)}ab`;
    expect(utf8Bytes(v)).toBe(32768);
    expect(expectOk({ appendSystemPrompt: v })).toEqual({ appendSystemPrompt: v });
  });

  it('空字符串合法（等同于不带，由中转端处理）', () => {
    expect(parseParams('session.open', { appendSystemPrompt: '' }).ok).toBe(true);
  });

  it('含换行和中文的普通文本合法，原样保留', () => {
    const v = '请用中文回答。\n回答尽量简短。';
    expect(expectOk({ appendSystemPrompt: v })).toEqual({ appendSystemPrompt: v });
  });
});

describe('agent-session / 按对话禁用 Skill / Skill 名不合法', () => {
  it('前提：常量和规格一致（最多 256 项，每个最长 128 个字符）', () => {
    expect(MAX_DISABLED_ENTRIES).toBe(256);
    expect(MAX_DISABLED_NAME_LENGTH).toBe(128);
  });

  it.each([
    ['有 a,b', ['pdf', 'a,b']],
    ['有 x)', ['x)']],
    ['有 Skill(x)', ['Skill(x)']],
    ['有空字符串', ['']],
    ['有超过 128 个字符的名字', ['s'.repeat(MAX_DISABLED_NAME_LENGTH + 1)]],
    ['首字符是 .', ['.pdf']],
    ['首字符是 -', ['-pdf']],
    ['首字符是 :', [':pdf']],
    ['有空格', ['my skill']],
    ['有斜杠', ['a/b']],
    ['有非 ASCII 字母', ['技能']],
    ['有换行', ['pdf\n']],
    ['有不是字符串的项', ['pdf', 1]],
    ['有 null 项', [null]],
  ])('disabledSkills %s：BAD_REQUEST', (_label, value) => {
    expectBad({ disabledSkills: value });
  });

  it('超过 256 项：BAD_REQUEST', () => {
    expectBad({ disabledSkills: Array.from({ length: MAX_DISABLED_ENTRIES + 1 }, (_, i) => `skill-${i}`) });
  });

  it.each([
    ['字符串', 'pdf'],
    ['对象', { 0: 'pdf' }],
    ['null', null],
    ['数字', 1],
  ])('disabledSkills 不是数组（%s）：BAD_REQUEST', (_label, value) => {
    expectBad({ disabledSkills: value });
  });

  it('合法的名字能通过，原样保留', () => {
    const names = ['design:ux-copy', 'pdf', 'a', '9lives', 'my_skill.v2', 'plugin:name:sub-skill', 's'.repeat(MAX_DISABLED_NAME_LENGTH)];
    expect(expectOk({ disabledSkills: names })).toEqual({ disabledSkills: names });
  });

  it('正好 256 项、空数组都合法', () => {
    const many = Array.from({ length: MAX_DISABLED_ENTRIES }, (_, i) => `skill-${i}`);
    expect(expectOk({ disabledSkills: many })).toEqual({ disabledSkills: many });
    expect(expectOk({ disabledSkills: [] })).toEqual({ disabledSkills: [] });
  });
});

describe('agent-session / 按对话禁用 MCP 服务器 / 服务器名不合法', () => {
  it.each([
    ['有 ::（规范化后是 __）', ['::']],
    ['有 a__b（含 __）', ['my-db', 'a__b']],
    ['有「 x」（规范化后以 _ 开头）', [' x']],
    ['有「x:」（规范化后以 _ 结尾）', ['x:']],
    ['有「_x」（以 _ 开头）', ['_x']],
    ['有「a:_b」（规范化后含 __）', ['a:_b']],
    ['有含换行的名字', ['my\ndb']],
    ['有含回车的名字', ['my\rdb']],
    ['有含制表符的名字', ['my\tdb']],
    ['有含 NUL 的名字', ['my\u0000db']],
    ['有含 DEL（U+007F）的名字', ['my\u007fdb']],
    ['有空字符串', ['']],
    ['有超过 128 个字符的名字', ['m'.repeat(MAX_DISABLED_NAME_LENGTH + 1)]],
    ['有不是字符串的项', ['my-db', 2]],
  ])('disabledMcpServers %s：BAD_REQUEST', (_label, value) => {
    expectBad({ disabledMcpServers: value });
  });

  it('超过 256 项：BAD_REQUEST', () => {
    expectBad({ disabledMcpServers: Array.from({ length: MAX_DISABLED_ENTRIES + 1 }, (_, i) => `server-${i}`) });
  });

  it.each([
    ['字符串', 'my-db'],
    ['对象', { name: 'my-db' }],
    ['null', null],
  ])('disabledMcpServers 不是数组（%s）：BAD_REQUEST', (_label, value) => {
    expectBad({ disabledMcpServers: value });
  });

  it('合法的名字能通过，交给中转端的是规范化之前的名字', () => {
    const names = ['plugin:design:slack', 'my-db', 'claude.ai Gmail', 'a', 'm'.repeat(MAX_DISABLED_NAME_LENGTH)];
    expect(expectOk({ disabledMcpServers: names })).toEqual({ disabledMcpServers: names });
  });

  it('正好 256 项、空数组都合法', () => {
    const many = Array.from({ length: MAX_DISABLED_ENTRIES }, (_, i) => `server-${i}`);
    expect(expectOk({ disabledMcpServers: many })).toEqual({ disabledMcpServers: many });
    expect(expectOk({ disabledMcpServers: [] })).toEqual({ disabledMcpServers: [] });
  });
});

describe('agent-session / 按对话禁用 MCP 服务器 / 服务器名的规范化（normalizeMcpServerName）', () => {
  it.each([
    ['plugin:design:slack', 'plugin_design_slack'],
    ['my-db', 'my-db'],
    ['my_db', 'my_db'],
    ['claude.ai Gmail', 'claude_ai_Gmail'],
    ['A1-b_2', 'A1-b_2'],
    ['a.b c', 'a_b_c'],
  ])('%s 规范化成 %s', (name, out) => {
    expect(normalizeMcpServerName(name)).toBe(out);
  });

  it.each([
    ['::', '规范化后是 __'],
    ['a__b', '含 __'],
    [' x', '规范化后以 _ 开头'],
    ['x ', '规范化后以 _ 结尾'],
    ['_x', '以 _ 开头'],
    ['x_', '以 _ 结尾'],
    ['a:_b', '规范化后含 __'],
    [':', '规范化后是 _'],
  ])('%s 判为不合法（%s），返回 null', (name) => {
    expect(normalizeMcpServerName(name)).toBeNull();
  });
});

describe('agent-session / 分叉对话 / 分叉参数不合法', () => {
  it.each([
    ['带 forkAt 但不带 resume', { forkAt: UUID }],
    ['带 forkAt 但不带 resume（带了别的参数）', { forkAt: UUID, cwd: '/w', model: 'haiku' }],
    ['forkAt 不是 UUID', { resume: UUID, forkAt: 'not-a-uuid' }],
    ['forkAt 少一位', { resume: UUID, forkAt: UUID2.slice(0, -1) }],
    ['forkAt 多一位', { resume: UUID, forkAt: `${UUID2}0` }],
    ['forkAt 带路径', { resume: UUID, forkAt: `../${UUID2}` }],
    ['forkAt 是空字符串', { resume: UUID, forkAt: '' }],
    ['forkAt 不是字符串', { resume: UUID, forkAt: 1 }],
    ['forkAt 是 null', { resume: UUID, forkAt: null }],
  ])('%s：BAD_REQUEST', (_label, params) => {
    expectBad(params);
  });

  it('forkAt 和 resume 一起出现、都是 UUID：合法', () => {
    expect(expectOk({ cwd: '/w', resume: UUID, forkAt: UUID2 })).toEqual({ cwd: '/w', resume: UUID, forkAt: UUID2 });
  });
});

describe('agent-session / 开会话 / 新参数和原有参数一起出现', () => {
  it('带全部参数都合法，原样保留', () => {
    const params = {
      cwd: '/w',
      model: 'haiku',
      permissionMode: 'plan',
      effort: 'low',
      resume: UUID,
      appendSystemPrompt: '请用中文回答',
      disabledSkills: ['design:ux-copy', 'pdf'],
      disabledMcpServers: ['plugin:design:slack', 'my-db'],
      forkAt: UUID2,
    };
    expect(expectOk(params)).toEqual(params);
  });

  it('原有参数的校验不受影响：不带参数仍合法', () => {
    expect(expectOk({})).toEqual({});
  });
});
