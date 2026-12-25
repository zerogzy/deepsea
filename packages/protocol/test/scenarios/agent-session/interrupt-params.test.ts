// 场景测试：session.interrupt 的 stopTasks 参数、session.pendingRequests 的 sid 参数的校验
// 依据：openspec/changes/p1c-desktop-client/specs/agent-session/spec.md「停止时一并停掉后台任务 / stopTasks 不是布尔值」
// 及需求正文（stopTasks 取布尔值，不带时为 false）；specs/session-approval/spec.md「列出待回答的请求」（参数是 sid）；
// design.md 决策 6「参数校验」（stopTasks：布尔值）、决策 7（MethodSpec['session.interrupt'] 的 stopTasks、
// MethodSpec['session.pendingRequests'] 的 params {sid}）。
// 接口：parseParams（返回 BAD_REQUEST）、decodeFromClient / decodeAtAgent（对参数不合法的请求回复错误、不执行）。
//
// 本层只管参数本身合不合法；"不向 claude 发出任何请求"在 agent/test/scenarios/agent-session/stop-and-list.int.test.ts 断言。
import { describe, expect, it } from 'vitest';
import { MAX_ID_LENGTH, decodeAtAgent, decodeFromClient, parseParams } from '../../../src/index.ts';
import type { DecodeResult, Method, RawMessage } from '../../../src/index.ts';

const SID = 'deepsea-test-sid';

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

/** 参数不合法：parseParams 返回 BAD_REQUEST；使用端发来的和中转端收到的请求都回复 BAD_REQUEST。 */
function expectBad(method: Method, params: unknown): void {
  const r = parseParams(method, params);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
  expectReply(decodeFromClient(text({ ch: 'rpc', id: 'r1', method, params })), 'r1');
  expectReply(decodeAtAgent(text({ ch: 'rpc', id: 'm-1', cid: 'conn-1', method, params })), 'm-1');
}

/** 参数合法：parseParams 通过，返回解析后的参数。 */
function expectOk(method: Method, params: unknown): unknown {
  const r = parseParams(method, params);
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.params;
}

describe('agent-session / 停止时一并停掉后台任务 / stopTasks 不是布尔值', () => {
  it('stopTasks 为字符串 yes：BAD_REQUEST', () => {
    expectBad('session.interrupt', { sid: SID, stopTasks: 'yes' });
  });

  it('stopTasks 为其他非布尔值（1、0、null、"true"、对象、数组）：BAD_REQUEST', () => {
    for (const v of [1, 0, null, 'true', {}, [true]]) expectBad('session.interrupt', { sid: SID, stopTasks: v });
  });

  it('stopTasks 为 true 或 false：合法，原样交给中转端', () => {
    expect(expectOk('session.interrupt', { sid: SID, stopTasks: true })).toEqual({ sid: SID, stopTasks: true });
    expect(expectOk('session.interrupt', { sid: SID, stopTasks: false })).toEqual({ sid: SID, stopTasks: false });
  });

  it('不带 stopTasks：仍然合法（行为不变）', () => {
    expect(expectOk('session.interrupt', { sid: SID })).toEqual({ sid: SID });
  });

  it('带 stopTasks 时 sid 仍要合法', () => {
    expectBad('session.interrupt', { stopTasks: true });
    expectBad('session.interrupt', { sid: '', stopTasks: true });
  });
});

describe('session-approval / 列出待回答的请求 / 参数', () => {
  it('参数是合法的 sid：通过', () => {
    expect(expectOk('session.pendingRequests', { sid: SID })).toEqual({ sid: SID });
  });

  it('sid 缺失、为空、不是字符串、含不允许的字符、超长：BAD_REQUEST', () => {
    expectBad('session.pendingRequests', {});
    expectBad('session.pendingRequests', { sid: '' });
    expectBad('session.pendingRequests', { sid: 42 });
    expectBad('session.pendingRequests', { sid: 'bad/sid' });
    expectBad('session.pendingRequests', { sid: 'a'.repeat(MAX_ID_LENGTH + 1) });
  });
});
