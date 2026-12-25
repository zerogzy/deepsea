// 场景测试：audit-log / 记录 exec（三个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「记录 exec」；design.md 决策 10「记录」的 exec、exec.stream
// （stdin、stdout、stderr 各存前 256 KiB，另记总字节数和完整内容的 SHA-256；exec.stream 的 stdin 取使用端发来的 DATA，
// stdout、stderr 取中转端发来的 DATA、DATA_STDERR，退出码取 END；命令行含 mcp add-json 时 stdin 按 JSON 解析，env、headers
// 下的每个值换成 [已打码]）；manager/src/audit/types.ts（CapturedText {text, bytes, sha256}，AUDIT_CAPTURE_BYTES）；
// manager/src/audit/redact.ts（VALUE_MASK）。
import { streamEndFrame } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { AUDIT_CAPTURE_BYTES } from '../../../src/audit/types.ts';
import { VALUE_MASK } from '../../../src/audit/redact.ts';
import { execResult, isResponse, sendRpc } from '../helpers.ts';
import { agentStream, auditText, call, collectStream, enc, isClientRequest, sha256, subOnline, waitAudit } from './helpers.ts';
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

const execRecs = (recs: Rec[]): Rec[] => recs.filter((r) => r.cat === 'exec');

describe('audit-log / 记录 exec / 大输出截断', () => {
  test('exec 输出 1 MiB：审计里 stdout 是前 262144 字节，总字节数为 1048576，SHA-256 等于这 1 MiB 的 SHA-256', async () => {
    expect(AUDIT_CAPTURE_BYTES).toBe(262144);
    const { m, ctx } = await setup();
    // 每行 8 字节（7 位序号 + 换行），131072 行正好 1 MiB；每个位置的内容都不同，截断的位置错了能看出来
    const stdout = Array.from({ length: 131072 }, (_, i) => `${String(i).padStart(7, '0')}\n`).join('');
    expect(Buffer.byteLength(stdout)).toBe(1048576);
    const { res } = await call(ctx.c, ctx.A, 'x1', 'exec', { command: 'seq-dump --lines 131072', cwd: '/home/deepsea' }, { result: execResult(stdout) });
    expect(res.result?.stdout?.length, '使用端收到完整输出').toBe(1048576);

    const recs = await waitAudit(m, (r) => execRecs(r).length >= 1, 'exec 的记录');
    const r = execRecs(recs)[0]!;
    expect(r.kind).toBe('exec');
    expect(r.command).toBe('seq-dump --lines 131072');
    expect(r.cwd).toBe('/home/deepsea');
    expect(r.stdout.bytes).toBe(1048576);
    expect(r.stdout.sha256).toBe(sha256(stdout));
    expect(Buffer.byteLength(r.stdout.text)).toBe(262144);
    expect(r.stdout.text).toBe(stdout.slice(0, 262144));
    expect(r.stderr).toEqual({ text: '', bytes: 0, sha256: sha256('') });
    expect(r.stdin).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.truncated).toBe(false);
    expect(r.outcome).toEqual({ ok: true });
    expect(r.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
    expect(r.sub).toEqual({ id: ctx.subId, name: 'alice' });
    expect(r.conn?.identity).toBe(`sub:${ctx.subId}`);
  });
});

describe('audit-log / 记录 exec / 流式执行', () => {
  test('exec.stream 执行一条命令，stdin 有输入，stdout、stderr 都有输出，退出码为 3：审计里 stdout、stderr 和管理端转发的流数据一致，退出码为 3', async () => {
    const { m, ctx } = await setup();
    sendRpc(ctx.c, 'open-1', 'exec.stream', { streamId: 1, command: 'make build', cwd: '/home/deepsea/project' });
    const req = await ctx.A.next(isClientRequest('exec.stream'));
    const cid = req.cid as string;
    ctx.A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await ctx.c.next(isResponse('open-1'))).error).toBeUndefined();

    // 使用端写 stdin，中转端收到
    ctx.c.sendStream({ op: 'data', streamId: 1, data: enc('answer=yes\n') });
    const up = await ctx.A.nextStream((f) => f.op === 'data' && f.streamId === 1);
    expect(Buffer.from((up as { data: Uint8Array }).data).toString('utf8')).toBe('answer=yes\n');

    const parts: Array<['data' | 'data_stderr', string]> = [
      ['data', 'compiling a.c\n'],
      ['data_stderr', 'warning: unused variable\n'],
      ['data', 'compiling b.c\n'],
      ['data_stderr', 'error: build failed\n'],
    ];
    for (const [op, text] of parts) agentStream(ctx.A, cid, { op, streamId: 1, data: enc(text) });
    agentStream(ctx.A, cid, streamEndFrame(1, { exitCode: 3, signal: null, timedOut: false }));
    const { out, err, last } = await collectStream(ctx.c, 1);
    expect(last.op).toBe('end');

    const recs = await waitAudit(m, (r) => execRecs(r).length >= 1, 'exec.stream 的记录');
    const r = execRecs(recs)[0]!;
    expect(r.kind).toBe('exec_stream');
    expect(r.command).toBe('make build');
    expect(r.cwd).toBe('/home/deepsea/project');
    expect(r.stdout).toEqual({ text: out.toString('utf8'), bytes: out.length, sha256: sha256(out) });
    expect(r.stderr).toEqual({ text: err.toString('utf8'), bytes: err.length, sha256: sha256(err) });
    expect(r.stdout.text).toBe('compiling a.c\ncompiling b.c\n');
    expect(r.stderr.text).toBe('warning: unused variable\nerror: build failed\n');
    expect(r.stdin).toEqual({ text: 'answer=yes\n', bytes: 11, sha256: sha256('answer=yes\n') });
    expect(r.exitCode).toBe(3);
    expect(r.outcome).toEqual({ ok: true });
    expect(r.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
    expect(r.sub).toEqual({ id: ctx.subId, name: 'alice' });
  });
});

describe('audit-log / 记录 exec / 添加 MCP 时的 stdin', () => {
  test('执行 claude mcp add-json -s user -- m1 -，stdin 的 env、headers 里有秘密：审计里的 stdin 是 JSON，command 为 x，env.API_KEY 和 headers.Authorization 都是 [已打码]；审计文件里找不到 deepsea-mcp-secret', async () => {
    const { m, ctx } = await setup();
    const command = 'claude mcp add-json -s user -- m1 -';
    const stdin = '{"command":"x","env":{"API_KEY":"deepsea-mcp-secret"},"headers":{"Authorization":"Bearer deepsea-mcp-secret2"}}';
    await call(ctx.c, ctx.A, 'x1', 'exec', { command, stdin }, { result: execResult('Added stdio MCP server m1\n') });

    const recs = await waitAudit(m, (r) => execRecs(r).length >= 1, 'exec 的记录');
    const r = execRecs(recs)[0]!;
    expect(r.command).toBe(command);
    const parsed = JSON.parse(r.stdin.text) as Rec;
    expect(parsed.command).toBe('x');
    expect(parsed.env).toEqual({ API_KEY: VALUE_MASK });
    expect(parsed.headers).toEqual({ Authorization: VALUE_MASK });
    expect(VALUE_MASK).toBe('[已打码]');
    expect(r.stdout.text).toBe('Added stdio MCP server m1\n');
    expect(await auditText(m)).not.toContain('deepsea-mcp-secret');
  });

  // 第 1 轮审查 B3：exec.stream 的 stdin 照 exec 的规则打码，字节数和哈希按原文算
  test('用 exec.stream 执行 claude mcp add-json，stdin 分两段经 DATA 发出（参数里也带一段）：审计里 env、headers 都是 [已打码]，字节数和 SHA-256 按原文；审计文件里找不到 deepsea-mcp-secret', async () => {
    const { m, ctx } = await setup();
    const command = 'claude mcp add-json -s user -- m1 -';
    const stdin = '{"command":"x","env":{"API_KEY":"deepsea-mcp-secret"},"headers":{"Authorization":"Bearer deepsea-mcp-secret2"}}';
    const [p0, p1, p2] = [stdin.slice(0, 10), stdin.slice(10, 50), stdin.slice(50)];
    sendRpc(ctx.c, 'open-1', 'exec.stream', { streamId: 1, command, stdin: p0 });
    const req = await ctx.A.next(isClientRequest('exec.stream'));
    const cid = req.cid as string;
    ctx.A.send({ ch: 'rpc', id: req.id, result: {} });
    expect((await ctx.c.next(isResponse('open-1'))).error).toBeUndefined();
    ctx.c.sendStream({ op: 'data', streamId: 1, data: enc(p1) });
    ctx.c.sendStream({ op: 'data', streamId: 1, data: enc(p2) });
    for (let i = 0; i < 2; i++) await ctx.A.nextStream((f) => f.op === 'data' && f.streamId === 1);
    agentStream(ctx.A, cid, { op: 'data', streamId: 1, data: enc('Added stdio MCP server m1\n') });
    agentStream(ctx.A, cid, streamEndFrame(1, { exitCode: 0, signal: null, timedOut: false }));
    await collectStream(ctx.c, 1);

    const recs = await waitAudit(m, (r) => execRecs(r).length >= 1, 'exec.stream 的记录');
    const r = execRecs(recs)[0]!;
    expect(r.kind).toBe('exec_stream');
    expect(r.command).toBe(command);
    const parsed = JSON.parse(r.stdin.text) as Rec;
    expect(parsed.command).toBe('x');
    expect(parsed.env).toEqual({ API_KEY: VALUE_MASK });
    expect(parsed.headers).toEqual({ Authorization: VALUE_MASK });
    expect(r.stdin.bytes).toBe(Buffer.byteLength(stdin));
    expect(r.stdin.sha256).toBe(sha256(stdin));
    expect(await auditText(m)).not.toContain('deepsea-mcp-secret');
  });
});
