// P1b 新方法的参数、结果校验，以及流帧编解码的边界（p1b-files-and-streams design.md 决策 1、7、13；任务 2.4）。
import { describe, expect, it } from 'vitest';
import {
  decodeAtClient,
  decodeFromAgent,
  decodeStreamFrame,
  encodeStreamFrame,
  EXEC_MAX_TIMEOUT_MS,
  FS_LIST_MAX_ENTRIES,
  FS_PATH_MAX_BYTES,
  isMethod,
  isStreamMethod,
  MAX_FRAME_BYTES,
  MAX_STREAM_ID,
  parseFsFailedData,
  parseParams,
  parseResult,
  parseStreamEnd,
  STREAM_CONTROL_PAYLOAD_MAX_BYTES,
  STREAM_MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
} from '../src/index.ts';
import type { Method, StreamFrame } from '../src/index.ts';

function ok(method: Method, params: unknown): unknown {
  const r = parseParams(method, params);
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.params;
}

function bad(method: Method, params: unknown): void {
  const r = parseParams(method, params);
  expect(r.ok, JSON.stringify(params)?.slice(0, 200)).toBe(false);
  if (!r.ok) expect(r.error.code).toBe('BAD_REQUEST');
}

const P1B = ['exec.stream', 'fs.download', 'fs.upload', 'fs.list', 'fs.stat', 'fs.mkdir', 'fs.rename', 'fs.remove', 'fs.realpath'] as const;

describe('METHODS 里有 P1b 的九个方法', () => {
  it.each(P1B)('%s', (m) => expect(isMethod(m)).toBe(true));
  it('打开流的只有三个', () => {
    expect(P1B.filter((m) => isStreamMethod(m))).toEqual(['exec.stream', 'fs.download', 'fs.upload']);
    expect(isStreamMethod('exec')).toBe(false);
  });
});

describe('合法参数，多余字段被去掉', () => {
  it.each<[Method, Record<string, unknown>]>([
    ['exec.stream', { streamId: 1, command: 'ls' }],
    ['exec.stream', { streamId: MAX_STREAM_ID, command: 'ls', stdin: '', cwd: '/tmp', timeoutMs: EXEC_MAX_TIMEOUT_MS }],
    ['fs.download', { streamId: 7, path: 'a.txt' }],
    ['fs.upload', { streamId: 7, path: '/tmp/a', overwrite: true }],
    ['fs.list', { path: '.' }],
    ['fs.stat', { path: '中文/路径' }],
    ['fs.mkdir', { path: 'a/b', recursive: true }],
    ['fs.rename', { from: 'a', to: 'b', overwrite: false }],
    ['fs.remove', { path: 'a', recursive: false }],
    ['fs.realpath', { path: '.' }],
  ])('%s %j', (method, params) => {
    expect(ok(method, { ...params, extra: 1, cid: 'x' })).toEqual(params);
  });
});

describe('缺字段和取值不对', () => {
  it.each<[Method, unknown]>([
    ['exec.stream', { command: 'ls' }],
    ['exec.stream', { streamId: 1 }],
    ['exec.stream', { streamId: 1, command: '' }],
    ['exec.stream', { streamId: 1, command: 'a\0b' }],
    ['exec.stream', { streamId: 1, command: 'ls', stdin: 3 }],
    ['exec.stream', { streamId: 1, command: 'ls', timeoutMs: 0 }],
    ['exec.stream', { streamId: 1, command: 'ls', timeoutMs: 1.5 }],
    ['fs.download', { streamId: 1 }],
    ['fs.download', { path: 'a' }],
    ['fs.upload', { streamId: 1, path: 'a', overwrite: 'yes' }],
    ['fs.list', {}],
    ['fs.list', { path: 3 }],
    ['fs.stat', { path: '' }],
    ['fs.mkdir', { path: 'a', recursive: 1 }],
    ['fs.rename', { from: 'a' }],
    ['fs.rename', { to: 'b' }],
    ['fs.remove', { path: null }],
    ['fs.realpath', { path: ['.'] }],
  ])('%s %j', (method, params) => bad(method, params));

  it.each(P1B)('%s 的 params 不是对象', (m) => {
    bad(m, null);
    bad(m, 'x');
    bad(m, []);
  });
});

describe('streamId 的范围', () => {
  it.each([0, -1, MAX_STREAM_ID + 1, 1.5, '1', Number.NaN])('%s 不合法', (streamId) => {
    for (const m of ['exec.stream', 'fs.download', 'fs.upload'] as const) bad(m, { streamId, command: 'ls', path: 'a' });
  });
  it('1 和 2³²−1 合法', () => {
    expect(MAX_STREAM_ID).toBe(2 ** 32 - 1);
    ok('fs.download', { streamId: 1, path: 'a' });
    ok('fs.download', { streamId: MAX_STREAM_ID, path: 'a' });
  });
});

describe('路径：非空、不含 NUL、不含落单的代理项、按 UTF-8 不超过 4096 字节', () => {
  const pathMethods: Array<[Method, (p: string) => Record<string, unknown>]> = [
    ['fs.download', (p) => ({ streamId: 1, path: p })],
    ['fs.upload', (p) => ({ streamId: 1, path: p })],
    ['fs.list', (p) => ({ path: p })],
    ['fs.stat', (p) => ({ path: p })],
    ['fs.mkdir', (p) => ({ path: p })],
    ['fs.rename', (p) => ({ from: p, to: 'b' })],
    ['fs.rename', (p) => ({ from: 'a', to: p })],
    ['fs.remove', (p) => ({ path: p })],
    ['fs.realpath', (p) => ({ path: p })],
  ];
  it.each(pathMethods)('%s：含 NUL、空、超长的被拒，刚好 4096 字节的通过', (method, make) => {
    bad(method, make('a\0b'));
    bad(method, make('\0'));
    bad(method, make(''));
    bad(method, make('a'.repeat(FS_PATH_MAX_BYTES + 1)));
    // 按字节而不是按字符计：1366 个三字节的汉字是 4098 字节
    bad(method, make('中'.repeat(1366)));
    ok(method, make('a'.repeat(FS_PATH_MAX_BYTES)));
    ok(method, make('中'.repeat(1365) + 'a')); // 4096 字节
  });
  it.each(pathMethods)('%s：含落单的高位或低位代理项被拒，配对的代理项通过', (method, make) => {
    bad(method, make('a\ud800'));
    bad(method, make('\udc00b'));
    bad(method, make('a\udc00\ud800b')); // 顺序反了也不算配对
    ok(method, make('a\ud83d\ude00b')); // 😀
  });
  it('exec.stream 的 cwd 含 NUL 被拒', () => bad('exec.stream', { streamId: 1, command: 'ls', cwd: '/a\0' }));
});

describe('exec.stream 的 timeoutMs', () => {
  it('超过 10 分钟被拒，10 分钟整通过，不给也通过', () => {
    expect(EXEC_MAX_TIMEOUT_MS).toBe(600_000);
    bad('exec.stream', { streamId: 1, command: 'ls', timeoutMs: EXEC_MAX_TIMEOUT_MS + 1 });
    ok('exec.stream', { streamId: 1, command: 'ls', timeoutMs: EXEC_MAX_TIMEOUT_MS });
    expect(ok('exec.stream', { streamId: 1, command: 'ls' })).toEqual({ streamId: 1, command: 'ls' });
  });
});

describe('结果的校验', () => {
  const entry = { name: 'a.txt', type: 'file', size: 5, mtimeMs: 1, atimeMs: 2 };
  it('合法的结果', () => {
    expect(parseResult('exec.stream', {}).ok).toBe(true);
    expect(parseResult('fs.download', { size: 0, mtimeMs: 1_700_000_000_000 }).ok).toBe(true);
    expect(parseResult('fs.upload', {}).ok).toBe(true);
    expect(parseResult('fs.list', { entries: [entry], truncated: false, omitted: 0 }).ok).toBe(true);
    expect(parseResult('fs.stat', { type: 'dir', size: 4096, mtimeMs: 0, atimeMs: 0 }).ok).toBe(true);
    expect(parseResult('fs.mkdir', {}).ok).toBe(true);
    expect(parseResult('fs.realpath', { path: '/home/u' }).ok).toBe(true);
  });
  it('不合法的结果', () => {
    expect(parseResult('fs.download', { size: -1, mtimeMs: 1 }).ok).toBe(false);
    expect(parseResult('fs.download', { size: 1.5, mtimeMs: 1 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: [{ ...entry, type: 'fifo' }], truncated: false, omitted: 0 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: [{ ...entry, name: '' }], truncated: false, omitted: 0 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: [entry], truncated: false, omitted: -1 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: [entry], omitted: 0 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: Array(FS_LIST_MAX_ENTRIES + 1).fill(entry), truncated: true, omitted: 0 }).ok).toBe(false);
    expect(parseResult('fs.list', { entries: Array(FS_LIST_MAX_ENTRIES).fill(entry), truncated: true, omitted: 0 }).ok).toBe(true);
    expect(parseResult('fs.stat', { type: 'file', size: 1, mtimeMs: 'x', atimeMs: 0 }).ok).toBe(false);
    expect(parseResult('fs.realpath', { path: '' }).ok).toBe(false);
  });

  // 和 codec.test.ts 里 session.list 的同类测试用一样的上限：帧上限内能放下的元素个数
  it('fs.list 的结果里塞满非法条目很快被拒', () => {
    const n = Math.floor(MAX_FRAME_BYTES / 8);
    const entries = Array(n).fill({ name: 1 });
    const start = performance.now();
    const r = parseResult('fs.list', { entries, truncated: false, omitted: 0 });
    expect(performance.now() - start).toBeLessThan(2000);
    expect(r.ok).toBe(false);
  });
  it('fs.list 只有最后一个条目不合格时仍然拒绝', () => {
    expect(parseResult('fs.list', { entries: [entry, { ...entry, size: -1 }], truncated: false, omitted: 0 }).ok).toBe(false);
  });
});

describe('FS_FAILED 的 data 和 END 的载荷', () => {
  it('parseFsFailedData', () => {
    expect(parseFsFailedData({ reason: 'no_space' })).toEqual({ ok: true, data: { reason: 'no_space' } });
    expect(parseFsFailedData({ reason: 'no_space', path: '/x' })).toEqual({ ok: true, data: { reason: 'no_space' } });
    expect(parseFsFailedData({ reason: 'EACCES' }).ok).toBe(false);
    expect(parseFsFailedData(undefined).ok).toBe(false);
  });
  it('parseStreamEnd', () => {
    expect(parseStreamEnd('fs.download', { bytes: 3 })).toEqual({ ok: true, end: { bytes: 3 } });
    expect(parseStreamEnd('fs.upload', { bytes: -1 }).ok).toBe(false);
    expect(parseStreamEnd('exec.stream', { exitCode: null, signal: 'SIGKILL', timedOut: true }).ok).toBe(true);
    expect(parseStreamEnd('exec.stream', { exitCode: 0, signal: null }).ok).toBe(false);
    expect(parseStreamEnd('exec.stream', { bytes: 3 }).ok).toBe(false);
  });
});

describe('流帧：每种操作码在上限和超过上限 1 字节时', () => {
  const header = (op: number, cid?: string) => {
    const c = cid === undefined ? [] : [cid.length, ...Buffer.from(cid, 'ascii')];
    return [1, op, 0, 0, 0, 9, ...c];
  };
  const make = (op: number, payloadLen: number, cid?: string) => Uint8Array.from([...header(op, cid), ...new Uint8Array(payloadLen).fill(1)]);
  it.each<[string, number, number]>([
    ['DATA', 1, STREAM_MAX_DATA_BYTES],
    ['DATA_STDERR', 2, STREAM_MAX_DATA_BYTES],
    ['END', 4, STREAM_CONTROL_PAYLOAD_MAX_BYTES],
    ['ERROR', 5, STREAM_CONTROL_PAYLOAD_MAX_BYTES],
    ['CANCEL', 6, 0],
  ])('%s', (_n, op, max) => {
    for (const withCid of [false, true]) {
      const cid = withCid ? 'c1' : undefined;
      expect(decodeStreamFrame(make(op, max, cid), { withCid }).ok).toBe(true);
      expect(decodeStreamFrame(make(op, max + 1, cid), { withCid }).ok).toBe(false);
    }
  });
  it('CREDIT：载荷 4 字节，值在 1 到窗口之间；5 字节、值超窗口 1 都不行', () => {
    const credit = (bytes: number[]) => Uint8Array.from([...header(3), ...bytes]);
    const be = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    expect(decodeStreamFrame(credit(be(STREAM_WINDOW_BYTES)), { withCid: false })).toEqual({ ok: true, frame: { op: 'credit', streamId: 9, credit: STREAM_WINDOW_BYTES } });
    expect(decodeStreamFrame(credit(be(STREAM_WINDOW_BYTES + 1)), { withCid: false }).ok).toBe(false);
    expect(decodeStreamFrame(credit([...be(1), 0]), { withCid: false }).ok).toBe(false);
    expect(decodeStreamFrame(credit(be(0xffffffff)), { withCid: false }).ok).toBe(false);
  });
  it('流 ID 2³²−1 能编解码，最高位不当成符号', () => {
    const f: StreamFrame = { op: 'cancel', streamId: MAX_STREAM_ID };
    expect(decodeStreamFrame(encodeStreamFrame(f), { withCid: false })).toEqual({ ok: true, frame: f });
  });
  it('128 字符的 cid 能编解码', () => {
    const cid = 'a'.repeat(128);
    const f: StreamFrame = { op: 'credit', streamId: 3, credit: 1 };
    expect(decodeStreamFrame(encodeStreamFrame(f, cid), { withCid: true })).toEqual({ ok: true, frame: { ...f, cid } });
    expect(() => encodeStreamFrame(f, cid + 'a')).toThrow(RangeError);
  });
});

describe('流帧解码对任意输入不抛异常，耗时和长度成正比', () => {
  it('随机字节', () => {
    let seed = 42;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
    for (let i = 0; i < 20_000; i++) {
      const len = rand() % 40;
      const b = Uint8Array.from({ length: len }, rand);
      if (i % 3 === 0 && len > 0) b[0] = 1;
      if (i % 5 === 0 && len > 1) b[1] = (rand() % 6) + 1;
      expect(() => decodeStreamFrame(b, { withCid: i % 2 === 0 })).not.toThrow();
    }
  });
  it('16 MiB 的二进制消息很快被拒', () => {
    const b = new Uint8Array(MAX_FRAME_BYTES);
    b[0] = 1;
    b[1] = 1;
    b[5] = 1;
    const start = performance.now();
    expect(decodeAtClient({ data: b, binary: true }).kind).toBe('drop');
    expect(decodeFromAgent({ data: b, binary: true }).kind).toBe('drop');
    expect(performance.now() - start).toBeLessThan(200);
  });
});
