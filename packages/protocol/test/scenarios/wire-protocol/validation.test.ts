// 场景测试：wire-protocol / 收到的帧必须先校验再处理
// 依据：specs/wire-protocol/spec.md；参数约束见 src/methods.ts 的注释，解码结果的含义见 src/frames.ts 的 DecodeResult。
//
// 本层只断言解码结果的 kind：drop = 丢弃且连接保持；reply = 回复该 id 的错误、不执行。
// "连接保持"这类连接层面的行为要有真实的 WebSocket 服务才能测，在第 4 组管理端网关的测试中覆盖。
import { describe, it, expect } from 'vitest';
import {
  EXEC_MAX_TIMEOUT_MS,
  MAX_ID_LENGTH,
  decodeAtAgent,
  decodeAtClient,
  decodeFromAgent,
  decodeFromClient,
  parseParams,
} from '../../../src/index.ts';
import type { DecodeResult, RawMessage } from '../../../src/index.ts';

type Decoder = (raw: RawMessage) => DecodeResult<unknown>;

const DECODERS: Array<[string, Decoder]> = [
  ['decodeFromClient', decodeFromClient],
  ['decodeFromAgent', decodeFromAgent],
  ['decodeAtAgent', decodeAtAgent],
  ['decodeAtClient', decodeAtClient],
];

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

function req(method: string, params?: unknown, id = 'r1'): RawMessage {
  return text(params === undefined ? { ch: 'rpc', id, method } : { ch: 'rpc', id, method, params });
}

function agentReq(method: string, params?: unknown, id = 'm-1'): RawMessage {
  const base = { ch: 'rpc', id, cid: 'conn-1', method };
  return text(params === undefined ? base : { ...base, params });
}

const userMessage = { type: 'user', message: { role: 'user', content: 'hello' } };

describe('wire-protocol / 收到的帧必须先校验再处理', () => {
  describe('不是 JSON 的消息', () => {
    it.each(DECODERS)('%s 丢弃无法解析为 JSON 的文本', (_name, decode) => {
      for (const data of ['not json', '{"ch":"rpc",', '', '{ch:rpc}']) {
        expect(decode({ data, binary: false }).kind, JSON.stringify(data)).toBe('drop');
      }
    });

    it.each(DECODERS)('%s 丢弃不是对象的 JSON', (_name, decode) => {
      for (const data of ['null', '42', '"rpc"', 'true', '[]', '[{"ch":"rpc"}]']) {
        expect(decode({ data, binary: false }).kind, data).toBe('drop');
      }
    });

    it.each(DECODERS)('%s 丢弃缺少 ch 或 ch 未知的对象', (_name, decode) => {
      expect(decode(text({ id: 'r1', method: 'exec', params: { command: 'x' } })).kind).toBe('drop');
      expect(decode(text({ ch: 'shell', id: 'r1' })).kind).toBe('drop');
      expect(decode(text({ ch: 1, id: 'r1' })).kind).toBe('drop');
    });

    it('binary 为 false、data 是 Uint8Array 的消息按 UTF-8 文本解码', () => {
      const frame = { ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'echo 你好' } };
      const data = new TextEncoder().encode(JSON.stringify(frame));
      expect(decodeFromClient({ data, binary: false })).toEqual({ kind: 'ok', frame });
    });

    it.each(DECODERS)('%s 丢弃 binary 为 false 但不是合法 UTF-8 的 Uint8Array', (_name, decode) => {
      const prefix = new TextEncoder().encode('{"ch":"rpc","id":"r1","method":"exec","params":{"command":"');
      const suffix = new TextEncoder().encode('"}}');
      const data = new Uint8Array([...prefix, 0xff, 0xfe, 0xc3, ...suffix]);
      expect(decode({ data, binary: false }).kind).toBe('drop');
    });

    it('drop 的 reason 不包含帧的内容', () => {
      const secret = 'fake-secret-not-real-0123456789';
      const r = decodeFromClient({ data: `{"token":"${secret}"`, binary: false });
      expect(r.kind).toBe('drop');
      if (r.kind !== 'drop') return;
      expect(typeof r.reason).toBe('string');
      expect(r.reason).not.toContain(secret);
    });
  });

  describe('带 id 的非法 RPC 请求', () => {
    function expectBadRequest(r: DecodeResult<unknown>, id = 'r1'): void {
      expect(r.kind).toBe('reply');
      if (r.kind !== 'reply') return;
      expect(r.id).toBe(id);
      expect(r.error.code).toBe('BAD_REQUEST');
      expect(typeof r.error.message).toBe('string');
    }

    it.each([
      ['exec 缺 command', 'exec', {}],
      ['exec command 为空串', 'exec', { command: '' }],
      ['exec command 不是字符串', 'exec', { command: ['ls'] }],
      ['exec timeoutMs 超过最大值', 'exec', { command: 'x', timeoutMs: EXEC_MAX_TIMEOUT_MS + 1 }],
      ['exec timeoutMs 为 0', 'exec', { command: 'x', timeoutMs: 0 }],
      ['exec timeoutMs 不是整数', 'exec', { command: 'x', timeoutMs: 1.5 }],
      ['exec timeoutMs 是字符串', 'exec', { command: 'x', timeoutMs: '500' }],
      ['exec stdin 不是字符串', 'exec', { command: 'cat', stdin: 1 }],
      ['exec cwd 不是字符串', 'exec', { command: 'x', cwd: 1 }],
      ['session.open cwd 不是字符串', 'session.open', { cwd: 1 }],
      ['session.open model 不是字符串', 'session.open', { model: true }],
      ['session.send 缺 sid', 'session.send', { message: userMessage }],
      ['session.send sid 为空串', 'session.send', { sid: '', message: userMessage }],
      ['session.send sid 过长', 'session.send', { sid: 's'.repeat(MAX_ID_LENGTH + 1), message: userMessage }],
      ['session.send 缺 message', 'session.send', { sid: 'sess-1' }],
      ['session.send message.type 不是 user', 'session.send', {
        sid: 'sess-1', message: { type: 'assistant', message: { role: 'user', content: 'x' } } }],
      ['session.send message.role 不是 user', 'session.send', {
        sid: 'sess-1', message: { type: 'user', message: { role: 'assistant', content: 'x' } } }],
      ['session.send content 是数字', 'session.send', {
        sid: 'sess-1', message: { type: 'user', message: { role: 'user', content: 1 } } }],
      ['session.send 内容块缺 type', 'session.send', {
        sid: 'sess-1', message: { type: 'user', message: { role: 'user', content: [{ text: 'x' }] } } }],
      ['session.send 内容块 type 不是字符串', 'session.send', {
        sid: 'sess-1', message: { type: 'user', message: { role: 'user', content: [{ type: 1 }] } } }],
      ['session.send 内容块不是对象', 'session.send', {
        sid: 'sess-1', message: { type: 'user', message: { role: 'user', content: ['x'] } } }],
      ['session.send message 缺 message 字段', 'session.send', { sid: 'sess-1', message: { type: 'user' } }],
      ['session.interrupt 缺 sid', 'session.interrupt', {}],
      ['session.close sid 不是字符串', 'session.close', { sid: 1 }],
      ['session.subscribe 缺 afterSeq', 'session.subscribe', { sid: 'sess-1' }],
      ['session.subscribe afterSeq 为负数', 'session.subscribe', { sid: 'sess-1', afterSeq: -1 }],
      ['session.subscribe afterSeq 不是整数', 'session.subscribe', { sid: 'sess-1', afterSeq: 0.5 }],
      ['params 是数组', 'session.open', []],
      ['params 是字符串', 'exec', 'echo hi'],
      ['params 是 null', 'session.list', null],
    ])('%s：回复 BAD_REQUEST', (_name, method, params) => {
      expectBadRequest(decodeFromClient(req(method, params)));
      expectBadRequest(decodeAtAgent(agentReq(method, params, 'm-9')), 'm-9');
    });

    it('必须带参数的方法省略 params 时回复 BAD_REQUEST', () => {
      for (const method of ['exec', 'session.send', 'session.interrupt', 'session.close', 'session.subscribe']) {
        expectBadRequest(decodeFromClient(req(method)));
      }
    });

    it('session.open 和 session.list 省略 params 等同于 {}', () => {
      expect(decodeFromClient(req('session.open'))).toEqual({
        kind: 'ok',
        frame: { ch: 'rpc', id: 'r1', method: 'session.open', params: {} },
      });
      expect(decodeFromClient(req('session.list'))).toEqual({
        kind: 'ok',
        frame: { ch: 'rpc', id: 'r1', method: 'session.list', params: {} },
      });
    });

    it('边界值合法：sid 刚好 MAX_ID_LENGTH，timeoutMs 为 1 和最大值，afterSeq 为 0', () => {
      const sid = 's'.repeat(MAX_ID_LENGTH);
      expect(decodeFromClient(req('session.close', { sid })).kind).toBe('ok');
      expect(decodeFromClient(req('exec', { command: 'x', timeoutMs: 1 })).kind).toBe('ok');
      expect(decodeFromClient(req('exec', { command: 'x', timeoutMs: EXEC_MAX_TIMEOUT_MS })).kind).toBe('ok');
      expect(decodeFromClient(req('session.subscribe', { sid: 'sess-1', afterSeq: 0 })).kind).toBe('ok');
    });

    it('参数里多余的字段被去掉', () => {
      const r = decodeFromClient(req('session.close', { sid: 'sess-1', force: true }));
      expect(r).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'r1', method: 'session.close', params: { sid: 'sess-1' } } });
    });

    it('参数里的 __proto__ 不会污染解码结果', () => {
      const r = decodeFromClient({
        data: '{"ch":"rpc","id":"r1","method":"session.list","params":{"__proto__":{"polluted":1}}}',
        binary: false,
      });
      expect(r.kind).toBe('ok');
      if (r.kind !== 'ok') return;
      expect((r.frame.params as Record<string, unknown>)['polluted']).toBeUndefined();
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });

    it('用户消息内部的字段原样保留', () => {
      const message = {
        type: 'user',
        session_id: 'abc',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
          extra: 1,
        },
      };
      const r = decodeFromClient(req('session.send', { sid: 'sess-1', message }));
      expect(r).toEqual({
        kind: 'ok',
        frame: { ch: 'rpc', id: 'r1', method: 'session.send', params: { sid: 'sess-1', message } },
      });
    });

    it('content 为字符串的用户消息合法', () => {
      expect(decodeFromClient(req('session.send', { sid: 'sess-1', message: userMessage })).kind).toBe('ok');
    });

    it('错误回复里不带请求参数中的内容（不回显可能的凭据）', () => {
      const secret = 'fake-token-not-real-abcdef';
      const r = decodeFromClient(
        req('session.send', { sid: 'sess-1', message: { type: 'user', message: { role: 'user', content: 1 } }, token: secret }),
      );
      expect(r.kind).toBe('reply');
      expect(JSON.stringify(r)).not.toContain(secret);
    });

    it.each([
      ['缺 id', { ch: 'rpc', method: 'exec', params: {} }],
      ['id 不是字符串', { ch: 'rpc', id: 1, method: 'exec', params: {} }],
      ['id 为空串', { ch: 'rpc', id: '', method: 'exec', params: {} }],
      ['id 过长', { ch: 'rpc', id: 'r'.repeat(MAX_ID_LENGTH + 1), method: 'exec', params: {} }],
    ])('没有可用 id 的非法请求（%s）丢弃，不回复', (_name, frame) => {
      expect(decodeFromClient(text(frame)).kind).toBe('drop');
      expect(decodeAtAgent(text({ ...frame, cid: 'conn-1' })).kind).toBe('drop');
    });

    it.each([
      ['缺 cid', undefined],
      ['cid 不是字符串', 7],
      ['cid 为空串', ''],
      ['cid 过长', 'c'.repeat(MAX_ID_LENGTH + 1)],
    ])('中转端收到的请求 %s：回复 BAD_REQUEST', (_name, cid) => {
      const frame: Record<string, unknown> = { ch: 'rpc', id: 'm-5', method: 'session.list', params: {} };
      if (cid !== undefined) frame['cid'] = cid;
      expectBadRequest(decodeAtAgent(text(frame)), 'm-5');
    });

    it('中转端收到的请求 cid 刚好 MAX_ID_LENGTH 时合法', () => {
      const cid = 'c'.repeat(MAX_ID_LENGTH);
      expect(decodeAtAgent(text({ ch: 'rpc', id: 'm-5', cid, method: 'session.list', params: {} }))).toEqual({
        kind: 'ok',
        frame: { ch: 'rpc', id: 'm-5', cid, method: 'session.list', params: {} },
      });
    });

    it.each([
      ['method 不是字符串（数字）', 1],
      ['method 不是字符串（null）', null],
      ['method 不是字符串（数组）', ['exec']],
    ])('%s：回复 BAD_REQUEST', (_name, method) => {
      expectBadRequest(decodeFromClient(text({ ch: 'rpc', id: 'r1', method, params: {} })));
      expectBadRequest(decodeAtAgent(text({ ch: 'rpc', id: 'm-9', cid: 'conn-1', method, params: {} })), 'm-9');
    });

    it('接受请求的一端收到带合法 id 但没有 method 的帧（响应形状）：回复 BAD_REQUEST', () => {
      expectBadRequest(decodeFromClient(text({ ch: 'rpc', id: 'r1', result: {} })));
      expectBadRequest(decodeFromClient(text({ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 'x' } })));
      expectBadRequest(decodeFromClient(text({ ch: 'rpc', id: 'r1' })));
      expectBadRequest(decodeAtAgent(text({ ch: 'rpc', id: 'm-9', cid: 'conn-1', result: {} })), 'm-9');
    });

    it('id 刚好 MAX_ID_LENGTH 时可以回复', () => {
      const id = 'r'.repeat(MAX_ID_LENGTH);
      expectBadRequest(decodeFromClient(req('exec', {}, id)), id);
    });

    it('parseParams 对非法参数返回 BAD_REQUEST，对合法参数返回去掉多余字段的结果', () => {
      const bad = parseParams('exec', { command: '' });
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.error.code).toBe('BAD_REQUEST');
      expect(parseParams('exec', { command: 'ls', junk: 1 })).toEqual({ ok: true, params: { command: 'ls' } });
      expect(parseParams('session.open', undefined)).toEqual({ ok: true, params: {} });
      expect(parseParams('session.list', undefined)).toEqual({ ok: true, params: {} });
      expect(parseParams('session.subscribe', { sid: 'sess-1', afterSeq: 2 })).toEqual({
        ok: true,
        params: { sid: 'sess-1', afterSeq: 2 },
      });
    });
  });

  describe('未知的 RPC 方法', () => {
    function expectUnknownMethod(r: DecodeResult<unknown>, id: string): void {
      expect(r.kind).toBe('reply');
      if (r.kind !== 'reply') return;
      expect(r.id).toBe(id);
      expect(r.error.code).toBe('UNKNOWN_METHOD');
    }

    it.each(['session.destroy', 'shell', 'Exec', '', 'toString', '__proto__', 'constructor'])(
      '方法名 %j 回复 UNKNOWN_METHOD',
      (method) => {
        expectUnknownMethod(decodeFromClient(req(method, {})), 'r1');
        expectUnknownMethod(decodeAtAgent(agentReq(method, {}, 'm-3')), 'm-3');
      },
    );
  });

  describe('二进制消息', () => {
    const valid = JSON.stringify({ ch: 'rpc', id: 'r1', method: 'session.list', params: {} });

    it.each(DECODERS)('%s 丢弃二进制消息，即使内容是合法帧', (_name, decode) => {
      expect(decode({ data: new TextEncoder().encode(valid), binary: true }).kind).toBe('drop');
    });

    it.each(DECODERS)('%s 丢弃二进制消息，即使 data 是字符串', (_name, decode) => {
      expect(decode({ data: valid, binary: true }).kind).toBe('drop');
    });
  });

  describe('通道与链路不匹配（通道未知）', () => {
    it('管理端从客户端只接受 rpc 请求：会话事件和 ctl 丢弃', () => {
      expect(decodeFromClient(text({ ch: 'session', sid: 'sess-1', seq: 1, msg: {} })).kind).toBe('drop');
      expect(decodeFromClient(text({ ch: 'ctl', type: 'client_gone', cid: 'conn-1' })).kind).toBe('drop');
      expect(decodeFromClient(text({ ch: 'ctl', type: 'agent_status', online: true })).kind).toBe('drop');
    });

    it('管理端从中转端不接受 ctl', () => {
      expect(decodeFromAgent(text({ ch: 'ctl', type: 'agent_status', online: true })).kind).toBe('drop');
      expect(decodeFromAgent(text({ ch: 'ctl', type: 'client_gone', cid: 'conn-1' })).kind).toBe('drop');
    });

    it('中转端不接受会话事件和 agent_status', () => {
      expect(decodeAtAgent(text({ ch: 'session', sid: 'sess-1', seq: 1, cid: 'conn-1', msg: {} })).kind).toBe('drop');
      expect(decodeAtAgent(text({ ch: 'ctl', type: 'agent_status', online: true })).kind).toBe('drop');
    });

    it('接受响应的一端收到带 method 的请求形状的帧：丢弃，不回复', () => {
      const request = { ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'echo hi' } };
      expect(decodeAtClient(text(request)).kind).toBe('drop');
      expect(decodeFromAgent(text(request)).kind).toBe('drop');
      expect(decodeFromAgent(text({ ...request, cid: 'conn-1' })).kind).toBe('drop');
      // 未知方法名、带 result 的请求形状同样丢弃，不回 UNKNOWN_METHOD
      expect(decodeAtClient(text({ ch: 'rpc', id: 'r1', method: 'nope', params: {} })).kind).toBe('drop');
      expect(decodeFromAgent(text({ ch: 'rpc', id: 'r1', method: 'exec', result: {} })).kind).toBe('drop');
    });

    it('客户端不接受 client_gone', () => {
      expect(decodeAtClient(text({ ch: 'ctl', type: 'client_gone', cid: 'conn-1' })).kind).toBe('drop');
    });
  });
});
