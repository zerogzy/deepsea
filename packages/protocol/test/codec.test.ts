import { describe, expect, it } from 'vitest';
import {
  decodeAtAgent,
  decodeAtClient,
  decodeFromAgent,
  decodeFromClient,
  encodeFrame,
  errorFrame,
  parseParams,
  parseResult,
  parseStreamGapData,
  resultFrame,
  rpcError,
  valueDepthExceeds,
  MAX_JSON_DEPTH,
  FORWARDED_FRAME_MAX_BYTES,
  MAX_FRAME_BYTES,
  MAX_ID_LENGTH,
} from '../src/index.ts';
import type { RpcError } from '../src/index.ts';

const ev = (msg: string) => JSON.stringify({ ch: 'session', sid: 's', seq: 1, msg: { t: msg } });

describe('帧大小按 UTF-8 字节计', () => {
  it.each([
    ['ASCII', 'a'],
    ['两字节', 'é'],
    ['三字节', '中'],
    ['代理对（四字节）', '😀'],
    ['落单的高位代理', '\ud800'],
    ['落单的低位代理', '\udc00'],
    ['高位代理后跟普通字符', '\ud800a'],
  ])('%s：刚好等于上限通过，少一字节就关闭', (_name, s) => {
    const text = ev(s);
    const bytes = new TextEncoder().encode(text).byteLength;
    expect(decodeAtClient({ data: text, binary: false }, { maxBytes: bytes }).kind).toBe('ok');
    expect(decodeAtClient({ data: text, binary: false }, { maxBytes: bytes - 1 }).kind).toBe('close');
  });
});

describe('parseParams 的错误说明', () => {
  it('只写字段路径，不回显收到的值', () => {
    const r = parseParams('exec', { command: 'x', cwd: 42, timeoutMs: 'fake-token-abc' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.code).toBe('BAD_REQUEST');
    expect(r.error.message).toContain('cwd');
    expect(r.error.message).toContain('timeoutMs');
    expect(r.error.message).not.toContain('fake-token-abc');
    expect(r.error.message).not.toContain('42');
  });

  it('参数整个不是对象时没有路径', () => {
    const r = parseParams('session.close', 'fake-token-abc');
    expect(r).toEqual({ ok: false, error: { code: 'BAD_REQUEST', message: 'invalid params' } });
  });
});

describe('解码后的请求', () => {
  it('session.open 省略的可选参数不出现在结果里', () => {
    const r = decodeFromClient({ data: JSON.stringify({ ch: 'rpc', id: 'a', method: 'session.open' }), binary: false });
    expect(r).toEqual({ kind: 'ok', frame: { ch: 'rpc', id: 'a', method: 'session.open', params: {} } });
  });

  it('JSON 里的 __proto__ 键不进入结果', () => {
    const r = decodeFromClient({
      data: '{"ch":"rpc","id":"a","method":"session.close","params":{"sid":"s","__proto__":{"polluted":1}}}',
      binary: false,
    });
    expect(r.kind).toBe('ok');
    if (r.kind !== 'ok') return;
    expect(Object.keys(r.frame.params)).toEqual(['sid']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('响应帧的构造', () => {
  it('resultFrame 拒绝 undefined，免得编码出既无 result 也无 error 的帧', () => {
    expect(() => resultFrame('a', undefined)).toThrow(TypeError);
    expect(JSON.parse(encodeFrame(resultFrame('a', null)))).toEqual({ ch: 'rpc', id: 'a', result: null });
  });

  it('errorFrame 只复制 code、message、data', () => {
    const err = Object.assign(rpcError('INTERNAL', 'internal error'), { stack: '/home/x/a.ts:1', token: 'fake' });
    const frame = errorFrame('a', err as RpcError);
    expect(JSON.parse(encodeFrame(frame))).toEqual({ ch: 'rpc', id: 'a', error: { code: 'INTERNAL', message: 'internal error' } });
  });
});

describe('JSON 嵌套深度上限', () => {
  const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
  const frameWithDepth = (total: number) =>
    // 帧对象自身占 1 层，msg 占 1 层，其余是数组
    `{"ch":"session","sid":"s","seq":1,"msg":{"x":${nested(total - 2)}}}`;

  it('刚好等于上限通过，多一层丢弃', () => {
    expect(decodeAtClient({ data: frameWithDepth(MAX_JSON_DEPTH), binary: false }).kind).toBe('ok');
    expect(decodeAtClient({ data: frameWithDepth(MAX_JSON_DEPTH + 1), binary: false })).toEqual({
      kind: 'drop',
      reason: 'nesting too deep',
    });
  });

  it('字符串里的括号和转义的引号不算嵌套', () => {
    const inString = JSON.stringify({ ch: 'session', sid: 's', seq: 1, msg: { t: '\\"' + '['.repeat(200) + '{'.repeat(200) } });
    expect(decodeAtClient({ data: inString, binary: false }).kind).toBe('ok');
  });

  it('请求里超深的用户消息被丢弃，不回复（还没有解析出 id）', () => {
    const data = `{"ch":"rpc","id":"a","method":"session.send","params":{"sid":"s","message":{"type":"user","message":{"role":"user","content":"x"},"x":${nested(200)}}}}`;
    expect(decodeFromClient({ data, binary: false }).kind).toBe('drop');
  });

  it('上限内最深的帧也很快（帧大小上限内的深嵌套不会卡住）', () => {
    const data = `{"ch":"session","sid":"s","seq":1,"msg":{"x":${nested(8_000_000)}}}`;
    const start = performance.now();
    expect(decodeAtClient({ data, binary: false }).kind).toBe('drop');
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe('ID 的字符集', () => {
  const sessionEvent = (sid: string) => ({ data: JSON.stringify({ ch: 'session', sid, seq: 1, msg: {} }), binary: false });

  it.each(['.', '..', '-a', '_a', 'a:b', 'C:', 'a\nINJECT', 'a b', '../x', 'a/b', 'a\\b', '\u001b[31m', '\ud800', '中文', 'a\0'])('含不允许的字符 %j 时不合法', (bad) => {
    expect(decodeAtClient(sessionEvent(bad)).kind).toBe('drop');
    expect(decodeFromClient({ data: JSON.stringify({ ch: 'rpc', id: bad, method: 'session.list' }), binary: false }).kind).toBe('drop');
    expect(parseParams('session.close', { sid: bad }).ok).toBe(false);
    expect(
      decodeAtAgent({ data: JSON.stringify({ ch: 'rpc', id: 'm1', cid: bad, method: 'session.list' }), binary: false }).kind,
    ).toBe('reply');
  });

  it('字母、数字和 . _ - 都可以用（首字符是字母或数字）', () => {
    expect(decodeAtClient(sessionEvent('Ab09._-')).kind).toBe('ok');
  });
});

describe('命令、路径和模型名不能含 NUL', () => {
  it.each([
    ['exec', { command: 'ls\0' }],
    ['exec', { command: 'ls', cwd: '/tmp\0' }],
    ['session.open', { cwd: '/tmp\0x' }],
    ['session.open', { model: 'm\0' }],
  ] as const)('%s %j 回 BAD_REQUEST', (method, params) => {
    const r = parseParams(method, params);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
  });

  it('exec 的 stdin 可以含 NUL', () => {
    expect(parseParams('exec', { command: 'cat', stdin: 'a\0b' })).toEqual({ ok: true, params: { command: 'cat', stdin: 'a\0b' } });
  });
});

describe('maxBytes 选项', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5])('取值 %s 时抛 RangeError，不悄悄关掉大小检查', (maxBytes) => {
    expect(() => decodeAtClient({ data: '{}', binary: false }, { maxBytes })).toThrow(RangeError);
  });
});

describe('parseStreamGapData', () => {
  it('oldestSeq 是正整数时通过，多余字段去掉', () => {
    expect(parseStreamGapData({ oldestSeq: 5, x: 1 })).toEqual({ ok: true, data: { oldestSeq: 5 } });
  });

  it.each([undefined, null, {}, { oldestSeq: 0 }, { oldestSeq: -1 }, { oldestSeq: 1.5 }, { oldestSeq: '5' }])('%j 不合法', (data) => {
    expect(parseStreamGapData(data)).toEqual({ ok: false });
  });
});

describe('参数校验的补充用例', () => {
  it.each([
    ['session.subscribe', { sid: 's', afterSeq: '3' }],
    ['exec', { command: 'ls', timeoutMs: -5 }],
    ['session.open', { cwd: '' }],
    ['session.open', { model: '' }],
    ['exec', { command: '' }],
  ] as const)('%s %j 回 BAD_REQUEST', (method, params) => {
    const r = parseParams(method, params);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
  });
});

describe('管理端解码中转端发来的错误响应', () => {
  it('STREAM_GAP 的 data 原样保留', () => {
    const data = JSON.stringify({ ch: 'rpc', id: 'm1', error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 7 } } });
    expect(decodeFromAgent({ data, binary: false })).toEqual({
      kind: 'ok',
      frame: { ch: 'rpc', id: 'm1', error: { code: 'STREAM_GAP', message: 'gap', data: { oldestSeq: 7 } } },
    });
  });
});

describe('转发帧的上限', () => {
  it('比 MAX_FRAME_BYTES 多出的余量放得下 cid 和最长的 ID', () => {
    const longest = 'a'.repeat(MAX_ID_LENGTH);
    const growth = `,"cid":"${longest}"`.length + MAX_ID_LENGTH;
    expect(FORWARDED_FRAME_MAX_BYTES - MAX_FRAME_BYTES).toBeGreaterThanOrEqual(growth);
  });

  it('接近 MAX_FRAME_BYTES 的请求改写后仍在转发上限内', () => {
    const shell = (id: string, cid?: string) =>
      JSON.stringify(cid === undefined ? { ch: 'rpc', id, method: 'exec', params: { command: '' } } : { ch: 'rpc', id, cid, method: 'exec', params: { command: '' } });
    const pad = MAX_FRAME_BYTES - shell('r').length;
    const original = shell('r').replace('"command":""', `"command":"${'x'.repeat(pad)}"`);
    expect(decodeFromClient({ data: original, binary: false }).kind).toBe('ok');
    const longest = 'a'.repeat(MAX_ID_LENGTH);
    const forwarded = shell(longest, longest).replace('"command":""', `"command":"${'x'.repeat(pad)}"`);
    expect(decodeAtAgent({ data: forwarded, binary: false }, { maxBytes: FORWARDED_FRAME_MAX_BYTES }).kind).toBe('ok');
  });
});

describe('valueDepthExceeds', () => {
  const nestedValue = (depth: number): unknown => {
    // 最外层是对象（会话事件的 msg 必须是对象），往里对象和数组交替
    let v: unknown = depth % 2 === 0 ? [] : {};
    for (let i = depth - 1; i >= 1; i--) v = i % 2 === 0 ? [v] : { k: v };
    return v;
  };

  it('值本身是对象或数组时算第 1 层，刚好等于上限不超过', () => {
    expect(valueDepthExceeds(nestedValue(5), 5)).toBe(false);
    expect(valueDepthExceeds(nestedValue(6), 5)).toBe(true);
  });

  it('标量和 null 不算层', () => {
    expect(valueDepthExceeds('x', 0)).toBe(false);
    expect(valueDepthExceeds(null, 0)).toBe(false);
    expect(valueDepthExceeds({ a: 1, b: 'x', c: null }, 1)).toBe(false);
  });

  it('和解码端的数法一致：msg 不超过 MAX_JSON_DEPTH - 1 层的事件帧能通过解码', () => {
    const ok = nestedValue(MAX_JSON_DEPTH - 1);
    const tooDeep = nestedValue(MAX_JSON_DEPTH);
    expect(valueDepthExceeds(ok, MAX_JSON_DEPTH - 1)).toBe(false);
    expect(valueDepthExceeds(tooDeep, MAX_JSON_DEPTH - 1)).toBe(true);
    const frame = (msg: unknown) => ({ data: JSON.stringify({ ch: 'session', sid: 's', seq: 1, msg }), binary: false });
    expect(decodeAtClient(frame(ok)).kind).toBe('ok');
    expect(decodeAtClient(frame(tooDeep)).kind).toBe('drop');
  });

  it('百万层的对象不栈溢出，很快返回', () => {
    const deep = nestedValue(1_000_000);
    const start = performance.now();
    expect(valueDepthExceeds(deep, MAX_JSON_DEPTH - 1)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('循环引用不会死循环', () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(valueDepthExceeds(a, 10)).toBe(true);
  });
});

describe('数组校验遇到第一个不合格的元素就停', () => {
  const sendWithContent = (content: string) =>
    `{"ch":"rpc","id":"r1","method":"session.send","params":{"sid":"s1","message":{"type":"user","message":{"role":"user","content":${content}}}}}`;

  // 只给参数校验计时：构造 16 MiB 的帧再 JSON.parse 要 1–2 s，算进去会偶发超时，而它不是这里要验证的东西。
  // 所以直接构造参数对象，元素个数取帧上限内能放下的个数。修复前参数校验要 2–20 s，修复后在 100 ms 以内。
  it.each(['1', '{}', '[]', '{"type":1}'])('上限内塞满非法元素 %s 的 content 很快回 BAD_REQUEST', (item) => {
    const n = Math.floor((MAX_FRAME_BYTES - sendWithContent('[]').length) / (item.length + 1));
    // 对应的帧长：外壳 + n 个元素 + (n - 1) 个逗号，不超过帧上限
    expect(sendWithContent('[]').length + n * (item.length + 1) - 1).toBeLessThanOrEqual(MAX_FRAME_BYTES);
    const params = { sid: 's1', message: { type: 'user', message: { role: 'user', content: Array(n).fill(JSON.parse(item)) } } };
    const start = performance.now();
    const r = parseParams('session.send', params);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(r).toEqual({ ok: false, error: { code: 'BAD_REQUEST', message: 'invalid params: message.message.content' } });
  });

  it('塞满非法元素的帧经 decodeFromClient 回 BAD_REQUEST', () => {
    const r = decodeFromClient({ data: sendWithContent(`[${Array(1000).fill('1').join(',')}]`), binary: false });
    expect(r).toEqual({ kind: 'reply', id: 'r1', error: { code: 'BAD_REQUEST', message: 'invalid params: message.message.content' } });
  });

  it('只有最后一个元素不合格时仍然拒绝', () => {
    const r = decodeFromClient({ data: sendWithContent('[{"type":"text"},{"type":"text"},1]'), binary: false });
    expect(r.kind).toBe('reply');
  });

  it('合法的 content 数组照常通过，元素原样保留', () => {
    const r = decodeFromClient({ data: sendWithContent('[{"type":"text","text":"hi"}]'), binary: false });
    expect(r.kind).toBe('ok');
    if (r.kind === 'ok' && r.frame.method === 'session.send') {
      expect(r.frame.params.message.message.content).toEqual([{ type: 'text', text: 'hi' }]);
    }
  });

  it('session.list 的结果里塞满非法会话很快被拒', () => {
    const sessions = Array(2_000_000).fill({ sid: 1, state: 'x', lastSeq: -1 });
    const start = performance.now();
    const r = parseResult('session.list', { sessions });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(r.ok).toBe(false);
  });

  it('session.list 的结果只有最后一个会话不合格时仍然拒绝', () => {
    const good = { sid: 's1', state: 'idle', lastSeq: 0, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 };
    expect(parseResult('session.list', { sessions: [good, good] }).ok).toBe(true);
    expect(parseResult('session.list', { sessions: [good, { ...good, lastSeq: -1 }] }).ok).toBe(false);
  });
});
