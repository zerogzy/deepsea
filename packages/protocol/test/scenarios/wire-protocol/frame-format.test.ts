// 场景测试：wire-protocol / 帧是带通道字段的 JSON 文本
// 依据：specs/wire-protocol/spec.md；帧在各链路上的形状见 src/frames.ts 的注释（design.md 决策 6）。
import { describe, it, expect } from 'vitest';
import {
  decodeAtAgent,
  decodeAtClient,
  decodeFromAgent,
  decodeFromClient,
  encodeFrame,
  errorFrame,
  parseResult,
  resultFrame,
  rpcError,
} from '../../../src/index.ts';
import type { RawMessage } from '../../../src/index.ts';

function text(obj: unknown): RawMessage {
  return { data: JSON.stringify(obj), binary: false };
}

function keysOf(value: unknown): string[] {
  return Object.keys(value as object);
}

describe('wire-protocol / 帧是带通道字段的 JSON 文本', () => {
  describe('合法的会话事件帧', () => {
    it('客户端收到不带 cid 的会话事件，校验通过，msg 原样保留', () => {
      const frame = {
        ch: 'session',
        sid: 'sess-1',
        seq: 3,
        msg: { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] }, extra: { nested: true } },
      };
      const r = decodeAtClient(text(frame));
      expect(r).toEqual({ kind: 'ok', frame });
    });

    it('客户端收到的会话事件里多余的顶层字段被去掉，msg 内部不动', () => {
      const r = decodeAtClient(
        text({ ch: 'session', sid: 'sess-1', seq: 1, msg: { type: 'x', keep: 1 }, junk: 'zzz' }),
      );
      expect(r.kind).toBe('ok');
      if (r.kind !== 'ok') return;
      expect(keysOf(r.frame)).not.toContain('junk');
      expect(r.frame).toEqual({ ch: 'session', sid: 'sess-1', seq: 1, msg: { type: 'x', keep: 1 } });
    });

    it('管理端收到中转端发来的带 cid 的会话事件，校验通过', () => {
      const frame = { ch: 'session', sid: 'sess-1', seq: 1, cid: 'conn-1', msg: { type: 'system' } };
      expect(decodeFromAgent(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('中转端发来的会话事件缺少 cid 时判为非法帧，丢弃', () => {
      const r = decodeFromAgent(text({ ch: 'session', sid: 'sess-1', seq: 1, msg: { type: 'system' } }));
      expect(r.kind).toBe('drop');
    });

    it.each([
      ['seq 为 0', { seq: 0 }],
      ['seq 为负数', { seq: -1 }],
      ['seq 不是整数', { seq: 1.5 }],
      ['seq 是字符串', { seq: '3' }],
      ['sid 为空串', { sid: '' }],
      ['sid 不是字符串', { sid: 7 }],
      ['msg 是数组', { msg: [] }],
      ['msg 是字符串', { msg: 'hello' }],
      ['msg 是 null', { msg: null }],
    ])('会话事件字段不合法（%s）时丢弃', (_name, patch) => {
      const frame = { ch: 'session', sid: 'sess-1', seq: 3, msg: { type: 'x' }, ...patch };
      expect(decodeAtClient(text(frame)).kind).toBe('drop');
      expect(decodeFromAgent(text({ ...frame, cid: 'conn-1' })).kind).toBe('drop');
    });

    it('缺少 sid、seq 或 msg 时丢弃', () => {
      for (const missing of ['sid', 'seq', 'msg']) {
        const frame: Record<string, unknown> = { ch: 'session', sid: 'sess-1', seq: 3, msg: { type: 'x' } };
        delete frame[missing];
        expect(decodeAtClient(text(frame)).kind, `缺少 ${missing}`).toBe('drop');
      }
    });
  });

  describe('合法的 RPC 请求和响应', () => {
    it('管理端收到客户端的 exec 请求，校验通过', () => {
      const frame = { ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'echo hi' } };
      expect(decodeFromClient(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('客户端在请求里塞的路由字段 cid 在解码时被去掉（design.md 决策 6）', () => {
      const r = decodeFromClient(
        text({ ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'echo hi' }, cid: 'someone-else' }),
      );
      expect(r.kind).toBe('ok');
      if (r.kind !== 'ok') return;
      expect(keysOf(r.frame)).not.toContain('cid');
      expect(r.frame).toEqual({ ch: 'rpc', id: 'r1', method: 'exec', params: { command: 'echo hi' } });
    });

    it('中转端收到管理端转来的带 cid 的请求，校验通过', () => {
      const frame = { ch: 'rpc', id: 'm-42', cid: 'conn-1', method: 'exec', params: { command: 'echo hi' } };
      expect(decodeAtAgent(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('成功响应带相同的 id，只带 result 不带 error', () => {
      const f = resultFrame('r1', { sid: 'sess-1' });
      expect(f).toEqual({ ch: 'rpc', id: 'r1', result: { sid: 'sess-1' } });
      expect(keysOf(f)).not.toContain('error');
    });

    it('错误响应带相同的 id，只带 error 不带 result', () => {
      const f = errorFrame('r1', rpcError('NO_SUCH_SESSION', 'no such session'));
      expect(f).toEqual({ ch: 'rpc', id: 'r1', error: { code: 'NO_SUCH_SESSION', message: 'no such session' } });
      expect(keysOf(f)).not.toContain('result');
    });

    it('编码后的响应是 JSON 文本，客户端和管理端都能解码回原帧', () => {
      const ok = resultFrame('r1', { exitCode: 0 });
      const err = errorFrame('r2', rpcError('EXEC_FAILED', 'cwd not found'));
      for (const f of [ok, err]) {
        const s = encodeFrame(f);
        expect(typeof s).toBe('string');
        expect(JSON.parse(s)).toEqual(f);
        expect(decodeAtClient({ data: s, binary: false })).toEqual({ kind: 'ok', frame: f });
        expect(decodeFromAgent({ data: s, binary: false })).toEqual({ kind: 'ok', frame: f });
      }
    });

    it('result 为 null 的成功响应也合法', () => {
      const frame = { ch: 'rpc', id: 'r1', result: null };
      expect(decodeAtClient(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('同时带 result 和 error 的响应是非法帧，丢弃', () => {
      const frame = { ch: 'rpc', id: 'r1', result: {}, error: { code: 'INTERNAL', message: 'internal error' } };
      expect(decodeAtClient(text(frame)).kind).toBe('drop');
      expect(decodeFromAgent(text(frame)).kind).toBe('drop');
    });

    it('既不带 result 也不带 error 的响应是非法帧，丢弃', () => {
      expect(decodeAtClient(text({ ch: 'rpc', id: 'r1' })).kind).toBe('drop');
      expect(decodeFromAgent(text({ ch: 'rpc', id: 'r1' })).kind).toBe('drop');
    });

    it('错误响应里的错误码不在已知列表里时丢弃', () => {
      const frame = { ch: 'rpc', id: 'r1', error: { code: 'NOPE', message: 'x' } };
      expect(decodeAtClient(text(frame)).kind).toBe('drop');
      expect(decodeFromAgent(text(frame)).kind).toBe('drop');
    });

    it('错误响应里 message 不是字符串时丢弃', () => {
      const frame = { ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 1 } };
      expect(decodeAtClient(text(frame)).kind).toBe('drop');
    });

    it('响应的 id 缺失或不是字符串时丢弃', () => {
      expect(decodeAtClient(text({ ch: 'rpc', result: {} })).kind).toBe('drop');
      expect(decodeAtClient(text({ ch: 'rpc', id: 1, result: {} })).kind).toBe('drop');
      expect(decodeFromAgent(text({ ch: 'rpc', id: 1, result: {} })).kind).toBe('drop');
    });

    it('客户端按方法校验结果：合法结果通过，缺字段的不通过', () => {
      const opened = { sid: 'sess-1', claudeSessionId: '123e4567-e89b-42d3-a456-426614174000', attached: false };
      expect(parseResult('session.open', opened)).toEqual({ ok: true, result: opened });
      expect(parseResult('session.open', {}).ok).toBe(false);
      const exec = { exitCode: 0, signal: null, stdout: 'hi\n', stderr: '', timedOut: false, truncated: false };
      expect(parseResult('exec', exec)).toEqual({ ok: true, result: exec });
      expect(parseResult('exec', { ...exec, timedOut: 'no' }).ok).toBe(false);
      expect(
        parseResult('session.list', { sessions: [{ sid: 'sess-1', state: 'idle', lastSeq: 0, claudeSessionId: '123e4567-e89b-42d3-a456-426614174000', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 }] }).ok,
      ).toBe(true);
      expect(
        parseResult('session.list', { sessions: [{ sid: 'sess-1', state: 'weird', lastSeq: 0, claudeSessionId: '123e4567-e89b-42d3-a456-426614174000', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 }] }).ok,
      ).toBe(false);
    });
  });

  describe('ctl 通道（由管理端发出）', () => {
    it('客户端收到 agent_status，校验通过', () => {
      const frame = { ch: 'ctl', type: 'agent_status', online: true };
      expect(decodeAtClient(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('中转端收到 client_gone，校验通过', () => {
      const frame = { ch: 'ctl', type: 'client_gone', cid: 'conn-1' };
      expect(decodeAtAgent(text(frame))).toEqual({ kind: 'ok', frame });
    });

    it('agent_status 的 online 不是布尔值时丢弃', () => {
      expect(decodeAtClient(text({ ch: 'ctl', type: 'agent_status', online: 'yes' })).kind).toBe('drop');
    });

    it('client_gone 缺 cid 时丢弃', () => {
      expect(decodeAtAgent(text({ ch: 'ctl', type: 'client_gone' })).kind).toBe('drop');
    });

    it('未知的 ctl 类型丢弃', () => {
      expect(decodeAtClient(text({ ch: 'ctl', type: 'reboot' })).kind).toBe('drop');
      expect(decodeAtAgent(text({ ch: 'ctl', type: 'reboot' })).kind).toBe('drop');
    });
  });
});
