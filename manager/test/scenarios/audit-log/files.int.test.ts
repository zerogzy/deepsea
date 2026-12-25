// 场景测试：audit-log / 记录文件操作（两个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「记录文件操作」；design.md 决策 10「记录」的文件（fs.rename、
// fs.remove、fs.mkdir 在响应回来时写路径和结局；fs.upload、fs.download 在流结束时写路径、字节数、按管理端转发的 DATA 帧算的
// SHA-256 和结局（完成、取消、出错），不存内容；fs.list、fs.stat、fs.realpath 不记）；manager/src/audit/types.ts
// （kind transfer：method、path、bytes、sha256、outcome 'completed'|'cancelled'|'error'）。
import { streamEndFrame, STREAM_MAX_DATA_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, sendRpc } from '../helpers.ts';
import { agentStream, auditText, call, collectStream, isClientRequest, sha256, subOnline, waitAudit } from './helpers.ts';
import type { Rec, SubCtx } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function setup(): Promise<{ m: TestManager; ctx: SubCtx }> {
  const m = (tm = await startTestManager());
  const s = await m.adminSession();
  return { m, ctx: await subOnline(m, s, 'alice', 'vm-a') };
}

const transfers = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'file' && r.kind === 'transfer');

/** 一段确定的、不可压缩的字节，开头带一个便于在审计里查找的标记。 */
function content(bytes: number, marker: string): Buffer {
  const b = Buffer.alloc(bytes);
  let x = 0x12345678;
  for (let i = 0; i < bytes; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    b[i] = 0x61 + ((x >>> 16) % 26);
  }
  b.write(marker, 0, 'latin1');
  return b;
}

describe('audit-log / 记录文件操作 / 下载的哈希', () => {
  test('下载一个 100 KiB 的文件：审计里这条记录的字节数为 102400，SHA-256 等于管理端转发出去的数据的 SHA-256；审计里没有文件内容', async () => {
    const { m, ctx } = await setup();
    const marker = 'deepsea-test-file-content-marker-7f3a';
    const file = content(102400, marker);
    sendRpc(ctx.c, 'dl-1', 'fs.download', { streamId: 1, path: '/home/deepsea/data.bin' });
    const req = await ctx.A.next(isClientRequest('fs.download'));
    const cid = req.cid as string;
    ctx.A.send({ ch: 'rpc', id: req.id, result: { size: file.length, mtimeMs: 1_700_000_000_000 } });
    expect((await ctx.c.next(isResponse('dl-1'))).error).toBeUndefined();
    for (let off = 0; off < file.length; off += STREAM_MAX_DATA_BYTES) {
      agentStream(ctx.A, cid, { op: 'data', streamId: 1, data: file.subarray(off, Math.min(file.length, off + STREAM_MAX_DATA_BYTES)) });
    }
    agentStream(ctx.A, cid, streamEndFrame(1, { bytes: file.length }));
    const { out, last } = await collectStream(ctx.c, 1);
    expect(last.op).toBe('end');
    expect(out.length).toBe(102400);

    const recs = await waitAudit(m, (r) => transfers(r).length >= 1, '下载的记录');
    const r = transfers(recs)[0]!;
    expect(r).toMatchObject({ cat: 'file', kind: 'transfer', method: 'fs.download', path: '/home/deepsea/data.bin', bytes: 102400, outcome: 'completed' });
    expect(r.sha256).toBe(sha256(out));
    expect(r.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
    expect(r.sub).toEqual({ id: ctx.subId, name: 'alice' });
    expect(r.conn?.identity).toBe(`sub:${ctx.subId}`);
    // 不存内容
    expect(Object.keys(r)).not.toContain('data');
    expect(Object.keys(r)).not.toContain('content');
    const text = await auditText(m);
    expect(text).not.toContain(marker);
    expect(text).not.toContain(file.subarray(5000, 5064).toString('latin1'));
  });
});

describe('audit-log / 记录文件操作 / 取消的上传', () => {
  test('上传到一半取消：审计里这条记录的结局为取消，字节数是取消前转发的字节数，SHA-256 按转发的数据算', async () => {
    const { m, ctx } = await setup();
    sendRpc(ctx.c, 'up-1', 'fs.upload', { streamId: 2, path: '/home/deepsea/upload.bin' });
    const req = await ctx.A.next(isClientRequest('fs.upload'));
    ctx.A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await ctx.c.next(isResponse('up-1'))).error).toBeUndefined();

    const sent = content(3000, 'deepsea-test-upload-marker-c41e');
    const chunks = [sent.subarray(0, 1000), sent.subarray(1000, 3000)];
    for (const chunk of chunks) {
      ctx.c.sendStream({ op: 'data', streamId: 2, data: chunk });
      await ctx.A.nextStream((f) => f.op === 'data' && f.streamId === 2);
    }
    ctx.c.sendStream({ op: 'cancel', streamId: 2 });
    await ctx.A.nextStream((f) => f.op === 'cancel' && f.streamId === 2);

    const recs = await waitAudit(m, (r) => transfers(r).length >= 1, '上传的记录');
    const r = transfers(recs)[0]!;
    expect(r).toMatchObject({ method: 'fs.upload', path: '/home/deepsea/upload.bin', bytes: 3000, outcome: 'cancelled' });
    expect(r.sha256).toBe(sha256(sent));
    expect(await auditText(m)).not.toContain('deepsea-test-upload-marker-c41e');
  });
});

describe('audit-log / 记录文件操作（要求的其余部分）', () => {
  test('fs.rename、fs.remove、fs.mkdir 记路径和结果；fs.list、fs.stat、fs.realpath 不记', async () => {
    const { m, ctx } = await setup();
    await call(ctx.c, ctx.A, 'l', 'fs.list', { path: '/home/deepsea' }, { result: { entries: [], truncated: false, omitted: 0 } });
    await call(ctx.c, ctx.A, 'st', 'fs.stat', { path: '/home/deepsea/a' }, { result: { type: 'file', size: 1, mtimeMs: 0, atimeMs: 0 } });
    await call(ctx.c, ctx.A, 'rp', 'fs.realpath', { path: '/home/deepsea/a' }, { result: { path: '/home/deepsea/a' } });
    await call(ctx.c, ctx.A, 'mk', 'fs.mkdir', { path: '/home/deepsea/new', recursive: true }, { result: {} });
    await call(ctx.c, ctx.A, 'mv', 'fs.rename', { from: '/home/deepsea/a', to: '/home/deepsea/b' }, { result: {} });
    await call(ctx.c, ctx.A, 'rm', 'fs.remove', { path: '/home/deepsea/gone' }, { error: { code: 'FS_FAILED', message: 'not found', data: { reason: 'not_found' } } });

    const recs = await waitAudit(m, (r) => r.some((x) => x.method === 'fs.remove'), 'fs.remove 的记录');
    const ops = recs.filter((x) => x.cat === 'file');
    expect(ops.map((x) => x.method)).toEqual(['fs.mkdir', 'fs.rename', 'fs.remove']);
    expect(ops.map((x) => x.params)).toEqual([{ path: '/home/deepsea/new', recursive: true }, { from: '/home/deepsea/a', to: '/home/deepsea/b' }, { path: '/home/deepsea/gone' }]);
    expect(ops.map((x) => x.outcome)).toEqual([{ ok: true }, { ok: true }, { error: 'FS_FAILED' }]);
  });
});
