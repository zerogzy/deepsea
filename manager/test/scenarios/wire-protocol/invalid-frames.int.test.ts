// 场景测试：wire-protocol / 收到的帧必须先校验再处理 —— 管理端连接层面
// 依据：specs/wire-protocol/spec.md；解码规则见 packages/protocol/src/frames.ts 的 DecodeResult 说明。
// 协议包的编解码已有单元测试（packages/protocol/test/scenarios/wire-protocol/），这里只测真实网关上的连接行为：
// 非法帧被丢弃、不转发、不回复，连接保持；带合法 id 的非法请求回错误响应，不转发。
import { MAX_JSON_DEPTH } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestGateway } from '../../../../packages/test-kit/src/index.ts';
import type { TestConnection, TestGateway } from '../../../../packages/test-kit/src/index.ts';
import { isEvent, isRequest, isResponse, isRpc, sendRpc, subscribe } from '../helpers.ts';

let gw: TestGateway | undefined;
afterEach(async () => {
  await gw?.close();
  gw = undefined;
});

/** 嵌套 depth 层（帧对象本身算第 1 层）的 exec 请求文本。 */
function deepRequest(id: string, depth: number): string {
  // 帧对象第 1 层，params 第 2 层，params.x 起每层一个数组
  const arrays = depth - 2;
  return `{"ch":"rpc","id":"${id}","method":"exec","params":{"command":"deep","x":${'['.repeat(arrays)}${']'.repeat(arrays)}}}`;
}

/** 确认使用端连接仍然可用：发一个合法请求，中转端收到、回复，使用端收到响应。 */
async function assertClientStillServed(a: TestConnection, A: TestConnection, id: string): Promise<void> {
  sendRpc(a, id, 'session.list', {});
  const req = await A.next(isRequest);
  expect(req.method).toBe('session.list');
  A.send({ ch: 'rpc', id: req.id, result: { sessions: [] } });
  const res = await a.next(isResponse(id));
  expect(res.result).toEqual({ sessions: [] });
}

const CLIENT_DROPS: Array<[string, (c: TestConnection) => void]> = [
  ['不是 JSON 的文本', (c) => c.sendRaw('{"ch":"rpc","id":"x1","method":')],
  ['不符合流帧格式的二进制消息（把合法的 JSON 请求原样作为二进制发送）', (c) => c.sendRaw(Buffer.from(JSON.stringify({ ch: 'rpc', id: 'x2', method: 'session.list', params: {} })), { binary: true })],
  ['不是对象', (c) => c.sendRaw('[1,2,3]')],
  ['null', (c) => c.sendRaw('null')],
  ['未知通道', (c) => c.sendRaw(JSON.stringify({ ch: 'nope', id: 'x3', method: 'session.list', params: {} }))],
  ['客户端发会话事件', (c) => c.sendRaw(JSON.stringify({ ch: 'session', sid: 's1', seq: 1, msg: {} }))],
  ['嵌套过深的带 id 请求', (c) => c.sendRaw(deepRequest('x4', MAX_JSON_DEPTH + 1))],
  ['id 含不允许的字符', (c) => c.sendRaw(JSON.stringify({ ch: 'rpc', id: 'bad id\n', method: 'session.list', params: {} }))],
  ['id 首字符不合法', (c) => c.sendRaw(JSON.stringify({ ch: 'rpc', id: '-x5', method: 'session.list', params: {} }))],
  ['id 过长', (c) => c.sendRaw(JSON.stringify({ ch: 'rpc', id: 'a'.repeat(129), method: 'session.list', params: {} }))],
];

describe('wire-protocol / 收到的帧必须先校验再处理 / 非法帧之后连接保持（使用端 → 管理端）', () => {
  // 对应场景：不是 JSON 的消息、二进制消息（不符合流帧格式的二进制消息）、嵌套过深的帧、id 含不允许的字符
  test.each(CLIENT_DROPS)('%s：丢弃，不转发、不回复，连接保持', async (_name, sendBad) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    sendBad(a);
    await Promise.all([a.expectNoFrame(isRpc, 300), A.expectNoFrame(() => true, 300)]);
    expect(a.isOpen).toBe(true);
    await assertClientStillServed(a, A, 'after');
  });

  test('对照：嵌套正好 MAX_JSON_DEPTH 层的请求照常转发', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    a.sendRaw(deepRequest('ok-deep', MAX_JSON_DEPTH));
    const req = await A.next(isRequest);
    expect(req.params.command).toBe('deep');
  });
});

describe('wire-protocol / 收到的帧必须先校验再处理 / 非法帧之后连接保持（中转端 → 管理端）', () => {
  const AGENT_DROPS: Array<[string, (c: TestConnection, cid: string) => void]> = [
    ['不是 JSON 的文本', (c) => c.sendRaw('garbage{')],
    ['不符合流帧格式的二进制消息（把合法的 JSON 会话事件原样作为二进制发送）', (c, cid) => c.sendRaw(Buffer.from(JSON.stringify({ ch: 'session', sid: 's1', seq: 1, msg: { m: 'bin' }, cid })), { binary: true })],
    ['不是对象', (c) => c.sendRaw('"str"')],
    ['未知通道', (c, cid) => c.sendRaw(JSON.stringify({ ch: 'nope', sid: 's1', seq: 1, msg: {}, cid }))],
    ['中转端发请求形状的帧', (c) => c.sendRaw(JSON.stringify({ ch: 'rpc', id: 'x1', method: 'session.list', params: {} }))],
    ['会话事件缺 seq', (c, cid) => c.sendRaw(JSON.stringify({ ch: 'session', sid: 's1', msg: { m: 'noseq' }, cid }))],
    [
      '嵌套过深的会话事件',
      (c, cid) => {
        const arrays = MAX_JSON_DEPTH; // 帧第 1 层、msg 第 2 层，再加这么多层数组，超过上限
        c.sendRaw(`{"ch":"session","sid":"s1","seq":1,"cid":"${cid}","msg":{"x":${'['.repeat(arrays)}${']'.repeat(arrays)}}}`);
      },
    ],
  ];

  test.each(AGENT_DROPS)('%s：丢弃，不投递，连接保持', async (_name, sendBad) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    const cid = await subscribe(a, A, 's1');
    sendBad(A, cid);
    await a.expectNoFrame((f) => isRpc(f) || isEvent()(f), 300);
    expect(A.isOpen).toBe(true);
    // 之后的合法事件和请求照常处理
    A.send({ ch: 'session', sid: 's1', seq: 1, msg: { type: 'assistant' }, cid });
    expect((await a.next(isEvent('s1'))).seq).toBe(1);
    await assertClientStillServed(a, A, 'after');
  });
});

describe('wire-protocol / 收到的帧必须先校验再处理 / 带 id 的非法 RPC 请求', () => {
  test.each([
    ['exec 缺 command', { command: undefined }],
    ['exec 的 command 类型不对', { command: 42 }],
    ['exec 的 timeoutMs 超范围', { command: 'x', timeoutMs: 0 }],
    ['params 是 null', null],
  ])('%s：回 BAD_REQUEST，不转发', async (_name, params) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    a.send({ ch: 'rpc', id: 'bad-1', method: 'exec', params });
    const res = await a.next(isResponse('bad-1'));
    expect(Object.keys(res).sort()).toEqual(['ch', 'error', 'id']);
    expect(res.error.code).toBe('BAD_REQUEST');
    expect(typeof res.error.message).toBe('string');
    await A.expectNoFrame(isRequest, 300);
    expect(a.isOpen).toBe(true);
    await assertClientStillServed(a, A, 'after');
  });

  test('缺 method：回 BAD_REQUEST，不转发', async () => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    a.send({ ch: 'rpc', id: 'bad-2', params: {} });
    const res = await a.next(isResponse('bad-2'));
    expect(res.error.code).toBe('BAD_REQUEST');
    await A.expectNoFrame(isRequest, 300);
  });
});

describe('wire-protocol / 收到的帧必须先校验再处理 / 未知的 RPC 方法', () => {
  test.each(['no.such.method', 'shell', ''])('方法 "%s"：回 UNKNOWN_METHOD，不转发', async (method) => {
    gw = await startTestGateway();
    const A = await gw.connectAgent('agent-a');
    const a = await gw.connectClient('client-agent-a');
    a.send({ ch: 'rpc', id: 'um-1', method, params: {} });
    const res = await a.next(isResponse('um-1'));
    expect(Object.keys(res).sort()).toEqual(['ch', 'error', 'id']);
    expect(res.error.code).toBe('UNKNOWN_METHOD');
    expect(typeof res.error.message).toBe('string');
    await A.expectNoFrame(isRequest, 300);
    expect(a.isOpen).toBe(true);
    await assertClientStillServed(a, A, 'after');
  });
});
