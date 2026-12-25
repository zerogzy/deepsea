// 文件操作的单元测试（p1b-files-and-streams 任务 7.3、7.4，design.md 决策 6、7）：
// - FS_FAILED 的错误映射，message 不含路径和 errno 原文；
// - 上传在失败、取消、断开（使用端断开、和管理端断开）时不留下临时文件。
// 上传直接驱动真实的 StreamManager（假的发送函数），文件写在 deepsea-test- 前缀的临时目录。
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { canonicalTmpdir } from '../../packages/test-kit/src/index.ts';
import path from 'node:path';
import { STREAM_WINDOW_BYTES, parseStreamEndPayload, parseStreamErrorPayload } from '@deepsea/protocol';
import type { AgentStreamFrame, RpcError } from '@deepsea/protocol';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { RpcFailure } from '../src/connection.ts';
import { FS_FAILED_MESSAGE, UPLOAD_TEMP_PATTERN, fsFailure, fsReasonOf, fsStat, openUpload } from '../src/files.ts';
import { StreamManager } from '../src/streams.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(canonicalTmpdir(), 'deepsea-test-files-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('错误映射', () => {
  test('errno 按决策 7 的表映射，其他的为 other', () => {
    const table: Array<[string | undefined, string]> = [
      ['ENOENT', 'not_found'],
      ['EEXIST', 'exists'],
      ['ENOTDIR', 'not_dir'],
      ['EISDIR', 'is_dir'],
      ['ENOTEMPTY', 'not_empty'],
      ['EACCES', 'permission'],
      ['EPERM', 'permission'],
      ['ENOSPC', 'no_space'],
      ['EDQUOT', 'no_space'],
      ['EIO', 'other'],
      ['EBADF', 'other'],
      [undefined, 'other'],
      // 原型上的名字不能被当作表里的项
      ['__proto__', 'other'],
      ['toString', 'other'],
    ];
    for (const [code, reason] of table) expect([code, fsReasonOf(code)]).toEqual([code, reason]);
  });

  test('FS_FAILED 的 message 是固定文字，不含路径和 errno 原文', () => {
    const secretPath = '/home/deepsea/secret-dir/private.txt';
    const err = Object.assign(new Error(`ENOENT: no such file or directory, stat '${secretPath}'`), {
      code: 'ENOENT',
      errno: -2,
      syscall: 'stat',
      path: secretPath,
    });
    const failure = fsFailure(err);
    expect(failure).toBeInstanceOf(RpcFailure);
    expect(failure.error).toEqual({ code: 'FS_FAILED', message: FS_FAILED_MESSAGE, data: { reason: 'not_found' } });
    const text = JSON.stringify(failure.error);
    expect(text).not.toContain(secretPath);
    expect(text).not.toContain('secret-dir');
    expect(text).not.toContain('ENOENT');
    expect(text).not.toContain('stat');
  });

  test('不是文件系统错误的异常回 other；已经是 RpcFailure 的原样返回', () => {
    expect(fsFailure(new Error('boom')).error).toEqual({ code: 'FS_FAILED', message: FS_FAILED_MESSAGE, data: { reason: 'other' } });
    expect(fsFailure('x').error.data).toEqual({ reason: 'other' });
    const original = new RpcFailure({ code: 'CANCELLED', message: 'stream cancelled' });
    expect(fsFailure(original)).toBe(original);
  });

  test('真实的失败：不存在的路径回 not_found，错误里没有这个路径', async () => {
    const missing = path.join(dir, 'no-such-name-7f3a');
    let thrown: unknown;
    try {
      await fsStat({ path: missing }, { homeDir: dir });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(RpcFailure);
    const error = (thrown as RpcFailure).error;
    expect(error.code).toBe('FS_FAILED');
    expect(error.data).toEqual({ reason: 'not_found' });
    const text = JSON.stringify(error);
    expect(text).not.toContain('no-such-name-7f3a');
    expect(text).not.toContain('ENOENT');
  });
});

describe('上传不留下临时文件', () => {
  const CID = 'c1';
  const SID = 1;

  function setup() {
    const sent: AgentStreamFrame[] = [];
    const streams = new StreamManager({
      send: (f) => {
        sent.push(f);
        return true;
      },
      backlog: () => 0,
    });
    return { streams, sent };
  }

  const tempFiles = async () => (await readdir(dir)).filter((n) => UPLOAD_TEMP_PATTERN.test(n));

  /** 等到条件成立（异步收尾在后台进行）。 */
  async function until(cond: () => Promise<boolean> | boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await cond())) {
      if (Date.now() > deadline) throw new Error('condition not met');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** 打开上传、通知打开完成、送一块数据，确认临时文件已建好。 */
  async function openWithData(streams: StreamManager, overwrite = false) {
    const handle = streams.register(CID, SID, 'in');
    const result = await openUpload({ streamId: SID, path: 'target.bin', ...(overwrite ? { overwrite } : {}) }, handle, { homeDir: dir });
    expect(result).toEqual({});
    streams.opened(CID, SID);
    streams.handleFrame({ cid: CID, op: 'data', streamId: SID, data: new Uint8Array(1000).fill(7) });
    await until(async () => (await tempFiles()).length === 1);
    return handle;
  }

  const terminal = (sent: AgentStreamFrame[]) => sent.find((f) => f.op === 'end' || f.op === 'error');
  const errorOf = (f: AgentStreamFrame | undefined): RpcError | undefined =>
    f?.op === 'error' ? (parseStreamErrorPayload(f.payload) as { ok: true; error: RpcError }).error : undefined;

  test('成功：目标就位，没有临时文件', async () => {
    const { streams, sent } = setup();
    await openWithData(streams);
    streams.handleFrame({ cid: CID, op: 'end', streamId: SID, payload: new Uint8Array() });
    await until(() => terminal(sent) !== undefined);
    const end = terminal(sent)!;
    expect(end.op).toBe('end');
    expect(parseStreamEndPayload((end as { payload: Uint8Array }).payload)).toEqual({ ok: true, value: { bytes: 1000 } });
    expect(await readdir(dir)).toEqual(['target.bin']);
  });

  test('目标名 250 字节：临时文件名截短后建得出来，上传成功（统一审查第 1 轮 F-agent-4）', async () => {
    const { streams, sent } = setup();
    const name = 'a'.repeat(250);
    const handle = streams.register(CID, SID, 'in');
    expect(await openUpload({ streamId: SID, path: name }, handle, { homeDir: dir })).toEqual({});
    streams.opened(CID, SID);
    streams.handleFrame({ cid: CID, op: 'data', streamId: SID, data: new Uint8Array(10).fill(1) });
    streams.handleFrame({ cid: CID, op: 'end', streamId: SID, payload: new Uint8Array() });
    await until(() => terminal(sent) !== undefined);
    expect(terminal(sent)!.op).toBe('end');
    expect(await readdir(dir)).toEqual([name]);
  });

  test('失败（放到目标时目标已存在）：回 exists，删掉临时文件，已有的文件不变', async () => {
    const { streams, sent } = setup();
    await openWithData(streams);
    await writeFile(path.join(dir, 'target.bin'), 'other');
    streams.handleFrame({ cid: CID, op: 'end', streamId: SID, payload: new Uint8Array() });
    await until(() => terminal(sent) !== undefined);
    expect(errorOf(terminal(sent))).toMatchObject({ code: 'FS_FAILED', data: { reason: 'exists' } });
    expect(await tempFiles()).toEqual([]);
    expect(await readdir(dir)).toEqual(['target.bin']);
  });

  test('失败（违规：不等额度超出窗口）：删掉临时文件，目标不存在', async () => {
    const { streams, sent } = setup();
    await openWithData(streams);
    streams.handleFrame({ cid: CID, op: 'data', streamId: SID, data: new Uint8Array(65536) });
    for (let i = 0; i < STREAM_WINDOW_BYTES / 65536; i++) {
      streams.handleFrame({ cid: CID, op: 'data', streamId: SID, data: new Uint8Array(65536) });
    }
    expect(errorOf(terminal(sent))?.code).toBe('BAD_REQUEST');
    await until(async () => (await tempFiles()).length === 0);
    expect(await readdir(dir)).toEqual([]);
  });

  test('取消：删掉临时文件，目标不存在', async () => {
    const { streams, sent } = setup();
    await openWithData(streams);
    streams.handleFrame({ cid: CID, op: 'cancel', streamId: SID });
    expect(errorOf(terminal(sent))?.code).toBe('CANCELLED');
    await until(async () => (await tempFiles()).length === 0);
    expect(await readdir(dir)).toEqual([]);
  });

  test('打开中取消：打开以 CANCELLED 失败，不留临时文件', async () => {
    const { streams, sent } = setup();
    const handle = streams.register(CID, SID, 'in');
    const opening = openUpload({ streamId: SID, path: 'target.bin' }, handle, { homeDir: dir });
    streams.handleFrame({ cid: CID, op: 'cancel', streamId: SID });
    await expect(opening).rejects.toMatchObject({ error: { code: 'CANCELLED' } });
    streams.openFailed(CID, SID);
    await until(async () => (await readdir(dir)).length === 0);
    expect(sent).toEqual([]);
  });

  test('使用端断开：删掉临时文件，不发帧', async () => {
    const { streams, sent } = setup();
    await openWithData(streams);
    streams.dropClient(CID);
    await until(async () => (await tempFiles()).length === 0);
    expect(await readdir(dir)).toEqual([]);
    expect(terminal(sent)).toBeUndefined();
  });

  test('打开中使用端断开：打开失败，不留临时文件', async () => {
    const { streams } = setup();
    const handle = streams.register(CID, SID, 'in');
    const opening = openUpload({ streamId: SID, path: 'target.bin' }, handle, { homeDir: dir });
    streams.dropClient(CID);
    await expect(opening).rejects.toBeInstanceOf(RpcFailure);
    await until(async () => (await readdir(dir)).length === 0);
  });

  test('和管理端断开：删掉临时文件，不发帧', async () => {
    const { streams, sent } = setup();
    await openWithData(streams, true);
    streams.dropAll();
    await until(async () => (await tempFiles()).length === 0);
    expect(await readdir(dir)).toEqual([]);
    expect(terminal(sent)).toBeUndefined();
  });
});
