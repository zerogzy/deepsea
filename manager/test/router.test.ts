// 网关路由的单元测试（design.md 决策 6、7），连接用假的 Peer 代替 WebSocket。
import {
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  decodeStreamFrame,
  encodeStreamFrame,
  parseStreamErrorPayload,
  streamEndFrame,
  streamErrorFrame,
} from '@deepsea/protocol';
import type { StreamFrame } from '@deepsea/protocol';
import { describe, expect, test } from 'vitest';
import { createLogger } from '../src/log.ts';
import { CLOSE_REPLACED, CLOSE_TOO_LARGE, Router } from '../src/router.ts';
import type { Peer } from '../src/router.ts';

class FakePeer implements Peer {
  /** 发出的文本消息。 */
  sent: string[] = [];
  /** 发出的二进制消息（流帧）。 */
  binary: Uint8Array[] = [];
  closed: Array<{ code: number; reason: string }> = [];
  throwOnSend: Error | undefined;
  bufferedAmount = 0;
  send(data: string | Uint8Array): void {
    if (this.throwOnSend !== undefined) throw this.throwOnSend;
    if (typeof data === 'string') this.sent.push(data);
    else this.binary.push(data);
  }
  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }
  frames(): any[] {
    return this.sent.map((s) => JSON.parse(s));
  }
  take(): any[] {
    const f = this.frames();
    this.sent = [];
    return f;
  }
}

function setup() {
  const lines: string[] = [];
  const router = new Router(createLogger((l) => lines.push(l)));
  return { router, lines };
}

const text = (frame: unknown) => ({ data: JSON.stringify(frame), binary: false });
const req = (id: string, method: string, params: unknown = {}) => text({ ch: 'rpc', id, method, params });

describe('转发请求', () => {
  test('请求 ID 换成管理端的 ID、带上 cid，响应还原成原 ID 送回', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    expect(fwd).toEqual({ ch: 'rpc', id: expect.any(String), method: 'session.list', params: {}, cid: client.cid });
    expect(fwd.id).not.toBe('r1');
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'r1', result: { sessions: [] } }]);
    expect(router.pendingCount()).toBe(0);
  });

  test('使用端在帧里塞的 cid、agentId 等字段被去掉', () => {
    const { router } = setup();
    const ap = new FakePeer();
    router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', new FakePeer());
    router.handleClientMessage(client, text({ ch: 'rpc', id: 'r1', method: 'session.list', params: { cid: 'c99' }, cid: 'c99', agentId: 'b' }));
    const [fwd] = ap.take();
    expect(fwd.cid).toBe(client.cid);
    expect(fwd.agentId).toBeUndefined();
    expect(fwd.params).toEqual({});
  });

  test('同一个原 ID 重复发两次，各自得到自己的响应', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [f1, f2] = ap.take();
    expect(f1.id).not.toBe(f2.id);
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: f2.id, result: { sessions: [] } }));
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: f1.id, result: { sessions: [] } }));
    expect(cp.take().map((f) => f.id)).toEqual(['r1', 'r1']);
  });

  test('中转端不在线时立即回 AGENT_OFFLINE', () => {
    const { router } = setup();
    const cp = new FakePeer();
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'r1', error: { code: 'AGENT_OFFLINE', message: expect.any(String) } }]);
  });

  test('非法请求：带合法 id 的回错误，不转发；不是 JSON 的丢弃', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'nope'));
    router.handleClientMessage(client, req('r2', 'session.subscribe', { sid: 's' }));
    router.handleClientMessage(client, { data: '{', binary: false });
    expect(cp.take().map((f) => f.error.code)).toEqual(['UNKNOWN_METHOD', 'BAD_REQUEST']);
    expect(ap.sent).toEqual([]);
    expect(lines.some((l) => JSON.parse(l).event === 'frame_dropped')).toBe(true);
  });

  test('超过帧大小上限的帧关闭使用端连接（ws 的 maxPayload 之外的第二道检查）', () => {
    const { router } = setup();
    const cp = new FakePeer();
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, { data: new Uint8Array(MAX_FRAME_BYTES + 1), binary: true });
    expect(cp.closed).toEqual([{ code: CLOSE_TOO_LARGE, reason: expect.any(String) }]);
  });
});

describe('不信任中转端的路由', () => {
  test('响应的 id 不对应发往它、尚未完成的请求时丢弃', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: 'r1', result: {} }));
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: 'm1', result: {} }));
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    // 同一个 id 第二次回复：已经完成，丢弃
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    expect(cp.take()).toHaveLength(1);
  });

  test('中转端 B 回复发往 A 的请求时丢弃，A 的响应照常', () => {
    const { router } = setup();
    const pa = new FakePeer();
    const pb = new FakePeer();
    const cp = new FakePeer();
    const a = router.attachAgent('a', pa);
    const b = router.attachAgent('b', pb);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = pa.take();
    expect(pb.sent).toEqual([]);
    router.handleAgentMessage(b, text({ ch: 'rpc', id: fwd.id, result: { sessions: [{ sid: 'evil', state: 'idle', lastSeq: 0 }] } }));
    expect(cp.sent).toEqual([]);
    router.handleAgentMessage(a, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'r1', result: { sessions: [] } }]);
  });

  function subscribed(router: Router, agentPeer: FakePeer, agent: ReturnType<Router['attachAgent']>, client: ReturnType<Router['attachClient']>, sid: string) {
    router.handleClientMessage(client, req(`sub-${sid}`, 'session.subscribe', { sid, afterSeq: 0 }));
    const fwd = agentPeer.take().at(-1);
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: {} }));
  }

  test('事件只投递给订阅过该会话、并连在这台中转端上的连接，去掉 cid', () => {
    const { router } = setup();
    const pa = new FakePeer();
    const pb = new FakePeer();
    const ca = new FakePeer();
    const cb = new FakePeer();
    const a = router.attachAgent('a', pa);
    const b = router.attachAgent('b', pb);
    const clientA = router.attachClient('ca', 'a', ca);
    const clientB = router.attachClient('cb', 'b', cb);
    subscribed(router, pa, a, clientA, 's1');
    ca.take();
    const ev = { ch: 'session', sid: 's1', seq: 1, msg: { type: 'x' } };
    router.handleAgentMessage(a, text({ ...ev, cid: clientA.cid }));
    expect(ca.take()).toEqual([ev]);
    // 没订阅的会话
    router.handleAgentMessage(a, text({ ...ev, sid: 's2', cid: clientA.cid }));
    // B 把事件发给连在 A 上的使用端
    router.handleAgentMessage(b, text({ ...ev, cid: clientA.cid }));
    // 不存在的 cid
    router.handleAgentMessage(a, text({ ...ev, cid: 'c999' }));
    // A 把事件发给连在 B 上的使用端（即便 B 的使用端订阅了同名会话）
    subscribed(router, pb, b, clientB, 's1');
    cb.take();
    router.handleAgentMessage(a, text({ ...ev, cid: clientB.cid }));
    expect(ca.sent).toEqual([]);
    expect(cb.sent).toEqual([]);
  });

  test('订阅的响应还没回来时，补发的事件也能投递；订阅失败后不再投递', () => {
    const { router } = setup();
    const pa = new FakePeer();
    const cp = new FakePeer();
    const a = router.attachAgent('a', pa);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('s', 'session.subscribe', { sid: 's1', afterSeq: 0 }));
    const [fwd] = pa.take();
    router.handleAgentMessage(a, text({ ch: 'session', sid: 's1', seq: 1, msg: {}, cid: client.cid }));
    expect(cp.take()).toHaveLength(1);
    router.handleAgentMessage(a, text({ ch: 'rpc', id: fwd.id, error: { code: 'NO_SUCH_SESSION', message: 'x' } }));
    expect(cp.take()[0].error.code).toBe('NO_SUCH_SESSION');
    router.handleAgentMessage(a, text({ ch: 'session', sid: 's1', seq: 2, msg: {}, cid: client.cid }));
    expect(cp.sent).toEqual([]);
  });

  test('中转端发来的请求形状的帧丢弃', () => {
    const { router } = setup();
    const a = router.attachAgent('a', new FakePeer());
    const cp = new FakePeer();
    router.attachClient('c', 'a', cp);
    router.handleAgentMessage(a, req('x', 'exec', { command: 'id' }));
    expect(cp.sent).toEqual([]);
  });
});

describe('上线、离线和替换', () => {
  test('中转端上线、离线时通知绑定它的使用端，不通知别的', () => {
    const { router } = setup();
    const ca = new FakePeer();
    const cb = new FakePeer();
    router.attachClient('ca', 'a', ca);
    router.attachClient('cb', 'b', cb);
    const a = router.attachAgent('a', new FakePeer());
    expect(ca.take()).toEqual([{ ch: 'ctl', type: 'agent_status', online: true }]);
    router.detachAgent(a);
    expect(ca.take()).toEqual([{ ch: 'ctl', type: 'agent_status', online: false }]);
    expect(cb.sent).toEqual([]);
    expect(router.isAgentOnline('a')).toBe(false);
  });

  test('中转端断线时未完成的请求以 AGENT_OFFLINE 结束', () => {
    const { router } = setup();
    const cp = new FakePeer();
    const a = router.attachAgent('a', new FakePeer());
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    router.detachAgent(a);
    const frames = cp.take();
    expect(frames).toContainEqual({ ch: 'rpc', id: 'r1', error: { code: 'AGENT_OFFLINE', message: expect.any(String) } });
    expect(frames).toContainEqual({ ch: 'ctl', type: 'agent_status', online: false });
    expect(router.pendingCount()).toBe(0);
  });

  test('同一台中转端重复连接：关闭旧连接，旧连接未完成的请求结束，之后旧连接的帧和断开都不起作用', () => {
    const { router } = setup();
    const p1 = new FakePeer();
    const p2 = new FakePeer();
    const cp = new FakePeer();
    const old = router.attachAgent('a', p1);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = p1.take();
    const fresh = router.attachAgent('a', p2);
    expect(p1.closed).toEqual([{ code: CLOSE_REPLACED, reason: expect.any(String) }]);
    expect(cp.take()).toEqual([
      { ch: 'rpc', id: 'r1', error: { code: 'AGENT_OFFLINE', message: expect.any(String) } },
      { ch: 'ctl', type: 'agent_status', online: true },
    ]);
    router.handleAgentMessage(old, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    router.detachAgent(old);
    expect(cp.sent).toEqual([]);
    expect(router.isAgentOnline('a')).toBe(true);
    router.handleClientMessage(client, req('r2', 'session.list'));
    expect(p2.take()).toHaveLength(1);
    void fresh;
  });

  test('使用端断开时通知中转端 client_gone，迟到的响应丢弃', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const a = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    router.detachClient(client);
    expect(ap.take()).toEqual([{ ch: 'ctl', type: 'client_gone', cid: client.cid }]);
    router.handleAgentMessage(a, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    expect(cp.sent).toEqual([]);
    expect(router.pendingCount()).toBe(0);
  });

  test('中转端重新上线后，旧的订阅作废，要重新订阅才投递', () => {
    const { router } = setup();
    const p1 = new FakePeer();
    const cp = new FakePeer();
    const a1 = router.attachAgent('a', p1);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('s', 'session.subscribe', { sid: 's1', afterSeq: 0 }));
    router.handleAgentMessage(a1, text({ ch: 'rpc', id: p1.take()[0].id, result: {} }));
    router.detachAgent(a1);
    const a2 = router.attachAgent('a', new FakePeer());
    cp.take();
    router.handleAgentMessage(a2, text({ ch: 'session', sid: 's1', seq: 5, msg: {}, cid: client.cid }));
    expect(cp.sent).toEqual([]);
  });
});

describe('改写后超过转发上限（design.md 决策 7）', () => {
  // 写满 1e20 的数组：原文每个元素 5 个字节，重新编码后展开成 21 位数字，放大 4 倍以上
  function inflated(prefix: string, suffix: string): string {
    const room = MAX_FRAME_BYTES - prefix.length - suffix.length;
    const n = Math.floor((room + 1) / 5);
    const body = Array.from({ length: n }, () => '1e20').join(',');
    const s = `${prefix}${body}${suffix}`;
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    expect(Buffer.byteLength(s)).toBeGreaterThan(MAX_FRAME_BYTES - 10);
    return s;
  }

  test('请求：回 BAD_REQUEST，不转发，连接不断', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    const raw = inflated(
      '{"ch":"rpc","id":"big","method":"session.send","params":{"sid":"s1","message":{"type":"user","message":{"role":"user","content":"hi","pad":[',
      ']}}}}',
    );
    router.handleClientMessage(client, { data: raw, binary: false });
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'big', error: { code: 'BAD_REQUEST', message: expect.any(String) } }]);
    expect(ap.sent).toEqual([]);
    expect(cp.closed).toEqual([]);
    expect(ap.closed).toEqual([]);
    expect(router.pendingCount()).toBe(0);
    expect(lines.some((l) => JSON.parse(l).event === 'frame_too_large')).toBe(true);
    // 之后的请求照常转发
    router.handleClientMessage(client, req('r2', 'session.list'));
    expect(ap.take()).toHaveLength(1);
  });

  test('响应：回 INTERNAL，不转发原响应，连接不断', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, { data: inflated(`{"ch":"rpc","id":"${fwd.id}","result":[`, ']}'), binary: false });
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 'internal error' } }]);
    expect(cp.closed).toEqual([]);
    expect(ap.closed).toEqual([]);
  });

  test('打开流的结果超限：使用端收到 INTERNAL，中转端收到这条连接的 CANCEL，流注销', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'fs.download', { streamId: 3, path: 'a' }));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, { data: inflated(`{"ch":"rpc","id":"${fwd.id}","result":{"size":0,"mtimeMs":0,"x":[`, ']}}'), binary: false });
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 'internal error' } }]);
    expect(ap.binary.map((b) => decodeStreamFrame(b, { withCid: true }))).toEqual([
      { ok: true, frame: { op: 'cancel', streamId: 3, cid: client.cid } },
    ]);
    // 已注销：中转端随后发来的这个流的帧不再转给使用端
    router.handleAgentMessage(agent, { data: encodeStreamFrame({ op: 'data', streamId: 3, data: Uint8Array.of(1) }, client.cid), binary: true });
    expect(cp.binary).toEqual([]);
    expect(cp.closed).toEqual([]);
    expect(ap.closed).toEqual([]);
  });

  test('事件：丢弃并记日志', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('s', 'session.subscribe', { sid: 's1', afterSeq: 0 }));
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: ap.take()[0].id, result: {} }));
    cp.take();
    router.handleAgentMessage(agent, { data: inflated(`{"ch":"session","sid":"s1","seq":1,"cid":"${client.cid}","msg":{"pad":[`, ']}}'), binary: false });
    expect(cp.sent).toEqual([]);
    expect(lines.some((l) => JSON.parse(l).event === 'frame_too_large' && JSON.parse(l).what === 'event')).toBe(true);
  });

  test('订阅的响应超限改回 INTERNAL 时按订阅失败处理：之后这个会话的事件不再投递', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('s', 'session.subscribe', { sid: 's1', afterSeq: 0 }));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, { data: inflated(`{"ch":"rpc","id":"${fwd.id}","result":{"pad":[`, ']}}'), binary: false });
    expect(cp.take()).toEqual([{ ch: 'rpc', id: 's', error: { code: 'INTERNAL', message: 'internal error' } }]);
    router.handleAgentMessage(agent, text({ ch: 'session', sid: 's1', seq: 1, msg: {}, cid: client.cid }));
    expect(cp.sent).toEqual([]);
  });

  test('正好在转发上限以内的响应照常转发', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    const pad = 'x'.repeat(MAX_FRAME_BYTES - `{"ch":"rpc","id":"${fwd.id}","result":""}`.length);
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: pad }));
    const [out] = cp.take();
    expect(out.result).toBe(pad);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(FORWARDED_FRAME_MAX_BYTES);
  });
});

describe('未预料的异常（wire-protocol / 内部错误不泄露细节）', () => {
  const SECRET_PATH = '/home/deepsea/.claude/.credentials.json';

  function boom(): Error {
    const err = new Error(`ENOENT: open '${SECRET_PATH}' token=FAKE-TOKEN-XYZ`);
    err.stack = `Error: ${err.message}\n    at handler (${SECRET_PATH}:10:5)`;
    return err;
  }

  test('转发时抛出带路径和堆栈的异常：使用端收到 INTERNAL，不含路径、堆栈；日志只记类型名', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    ap.throwOnSend = boom();
    router.handleClientMessage(client, req('r1', 'session.list'));
    const out = cp.take();
    expect(out).toEqual([{ ch: 'rpc', id: 'r1', error: { code: 'INTERNAL', message: 'internal error' } }]);
    const all = cp.sent.join('') + JSON.stringify(out) + lines.join('\n');
    expect(all).not.toContain(SECRET_PATH);
    expect(all).not.toContain('FAKE-TOKEN-XYZ');
    expect(all).not.toContain('at handler');
    const entry = lines.map((l) => JSON.parse(l)).find((e) => e.event === 'internal_error');
    expect(entry).toMatchObject({ errorName: 'Error', path: '/client' });
    expect(router.pendingCount()).toBe(0);
    // 连接保持：下一个请求照常处理
    ap.throwOnSend = undefined;
    router.handleClientMessage(client, req('r2', 'session.list'));
    expect(ap.take()).toHaveLength(1);
  });

  test('异常的类型名含奇怪字符时日志里写成 Error', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', new FakePeer());
    const err = boom();
    err.name = 'Evil\nName';
    ap.throwOnSend = err;
    router.handleClientMessage(client, req('r1', 'session.list'));
    const entry = lines.map((l) => JSON.parse(l)).find((e) => e.event === 'internal_error');
    expect(entry.errorName).toBe('Error');
  });

  test('投递响应时抛异常：只记日志，中转端连接不受影响', () => {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    router.handleClientMessage(client, req('r1', 'session.list'));
    const [fwd] = ap.take();
    cp.throwOnSend = boom();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { sessions: [] } }));
    expect(lines.join('\n')).not.toContain(SECRET_PATH);
    expect(ap.closed).toEqual([]);
  });
});

describe('流（p1b-files-and-streams design.md 决策 4）', () => {
  const bin = (bytes: Uint8Array) => ({ data: bytes, binary: true });
  const fromClient = (f: StreamFrame) => bin(encodeStreamFrame(f));
  const fromAgent = (f: StreamFrame, cid: string) => bin(encodeStreamFrame(f, cid));
  const decodeAgentSide = (b: Uint8Array) => decodeStreamFrame(b, { withCid: true });
  const decodeClientSide = (b: Uint8Array) => decodeStreamFrame(b, { withCid: false });
  const payload = Uint8Array.from(Buffer.from('PAYLOAD-MARKER-7f3a'));

  function opened() {
    const { router, lines } = setup();
    const ap = new FakePeer();
    const cp = new FakePeer();
    const agent = router.attachAgent('a', ap);
    const client = router.attachClient('c', 'a', cp);
    return { router, lines, ap, cp, agent, client };
  }

  test('打开请求转发后、响应回来前流已登记：使用端的帧加上 cid 转给中转端', () => {
    const { router, ap, client } = opened();
    router.handleClientMessage(client, req('r1', 'fs.upload', { streamId: 5, path: 'a' }));
    const [fwd] = ap.take();
    expect(fwd.method).toBe('fs.upload');
    router.handleClientMessage(client, fromClient({ op: 'data', streamId: 5, data: payload }));
    expect(ap.binary).toHaveLength(1);
    expect(decodeAgentSide(ap.binary[0]!)).toEqual({ ok: true, frame: { op: 'data', streamId: 5, data: payload, cid: client.cid } });
  });

  test('中转端的帧去掉 cid 转给使用端；END 之后注销，后来的帧丢弃', () => {
    const { router, ap, cp, agent, client } = opened();
    router.handleClientMessage(client, req('r1', 'fs.download', { streamId: 2, path: 'a' }));
    const [fwd] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: fwd.id, result: { size: 3, mtimeMs: 0 } }));
    router.handleAgentMessage(agent, fromAgent({ op: 'data', streamId: 2, data: payload }, client.cid));
    router.handleAgentMessage(agent, fromAgent(streamEndFrame(2, { bytes: payload.byteLength }), client.cid));
    router.handleAgentMessage(agent, fromAgent({ op: 'data', streamId: 2, data: payload }, client.cid));
    expect(cp.binary.map((b) => decodeClientSide(b))).toEqual([
      { ok: true, frame: { op: 'data', streamId: 2, data: payload } },
      { ok: true, frame: streamEndFrame(2, { bytes: payload.byteLength }) },
    ]);
  });

  test('中转端被新连接替换：旧连接上已打开的流收到 ERROR AGENT_OFFLINE，打开中的只回 RPC 错误', () => {
    const { router, ap, cp, agent, client } = opened();
    router.handleClientMessage(client, req('r1', 'fs.download', { streamId: 1, path: 'a' }));
    router.handleClientMessage(client, req('r2', 'exec.stream', { streamId: 2, command: 'x' }));
    router.handleClientMessage(client, req('r3', 'fs.upload', { streamId: 3, path: 'b' }));
    const [f1, f2] = ap.take();
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: f1.id, result: { size: 1, mtimeMs: 0 } }));
    router.handleAgentMessage(agent, text({ ch: 'rpc', id: f2.id, result: {} }));
    cp.take();
    const ap2 = new FakePeer();
    router.attachAgent('a', ap2);
    const errors = cp.binary.map((b) => decodeClientSide(b)).map((r) => (r.ok && r.frame.op === 'error' ? [r.frame.streamId, parseStreamErrorPayload(r.frame.payload)] : r));
    expect(errors).toEqual([
      [1, { ok: true, error: { code: 'AGENT_OFFLINE', message: 'agent offline' } }],
      [2, { ok: true, error: { code: 'AGENT_OFFLINE', message: 'agent offline' } }],
    ]);
    expect(cp.frames()).toEqual(
      expect.arrayContaining([{ ch: 'rpc', id: 'r3', error: { code: 'AGENT_OFFLINE', message: 'agent offline' } }]),
    );
    // 旧连接再发这些流的帧、新连接冒用这些流 ID：都丢弃
    cp.binary = [];
    router.handleAgentMessage(agent, fromAgent({ op: 'data', streamId: 1, data: payload }, client.cid));
    expect(cp.binary).toEqual([]);
    // 注销后 ID 可以再用
    router.handleClientMessage(client, req('r4', 'fs.download', { streamId: 1, path: 'a' }));
    expect(ap2.take().map((f) => f.method)).toEqual(['fs.download']);
  });

  test('打开时 RPC 内部异常：流不留在登记里', () => {
    const { router, ap, client } = opened();
    ap.throwOnSend = new Error('send failed');
    router.handleClientMessage(client, req('r1', 'fs.download', { streamId: 1, path: 'a' }));
    ap.throwOnSend = undefined;
    router.handleClientMessage(client, req('r2', 'fs.download', { streamId: 1, path: 'a' }));
    expect(ap.take().map((f) => f.method)).toEqual(['fs.download']);
  });

  test('日志里没有流的载荷', () => {
    const { router, lines, ap, agent, client } = opened();
    router.handleClientMessage(client, req('r1', 'fs.upload', { streamId: 5, path: 'a' }));
    ap.take();
    router.handleClientMessage(client, fromClient({ op: 'data', streamId: 5, data: payload }));
    router.handleClientMessage(client, fromClient({ op: 'data', streamId: 6, data: payload })); // 没登记
    router.handleClientMessage(client, bin(Uint8Array.from([1, 9, 0, 0, 0, 5, ...payload]))); // 操作码不对
    router.handleAgentMessage(agent, fromAgent({ op: 'cancel', streamId: 5 }, client.cid)); // 方向不对
    router.handleAgentMessage(agent, fromAgent({ op: 'data', streamId: 5, data: payload }, 'c999')); // cid 不对
    router.handleAgentMessage(agent, fromAgent(streamErrorFrame(5, { code: 'FS_FAILED', message: 'PAYLOAD-MARKER-7f3a', data: { reason: 'other' } }), client.cid));
    expect(lines.join('\n')).not.toContain('PAYLOAD-MARKER');
    expect(lines.filter((l) => JSON.parse(l).event === 'frame_dropped')).toHaveLength(2);
  });
});

describe('client_flow（p1b-files-and-streams design.md 决策 8 第 3 条）', () => {
  test('发给使用端连接绑定的中转端，带这条连接的 cid', () => {
    const { router } = setup();
    const ap = new FakePeer();
    const bp = new FakePeer();
    router.attachAgent('a', ap);
    router.attachAgent('b', bp);
    const client = router.attachClient('c', 'a', new FakePeer());
    expect(router.sendClientFlow(client, true)).toBe(true);
    expect(router.sendClientFlow(client, false)).toBe(true);
    expect(ap.take()).toEqual([
      { ch: 'ctl', type: 'client_flow', cid: client.cid, paused: true },
      { ch: 'ctl', type: 'client_flow', cid: client.cid, paused: false },
    ]);
    expect(bp.take()).toEqual([]);
  });

  test('中转端不在线、或使用端连接已断开时不发', () => {
    const { router } = setup();
    const client = router.attachClient('c', 'a', new FakePeer());
    expect(router.sendClientFlow(client, true)).toBe(false);
    const ap = new FakePeer();
    router.attachAgent('a', ap);
    router.detachClient(client);
    ap.take(); // client_gone
    expect(router.sendClientFlow(client, false)).toBe(false);
    expect(ap.take()).toEqual([]);
  });
});
