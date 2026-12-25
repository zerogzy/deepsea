// 场景测试：audit-log / 订阅凭据外泄告警（三个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「订阅凭据外泄告警」；design.md 决策 11（查 Claude 凭据的格式和
// 字面的 .credentials.json；范围：会话消息、exec 的命令行、stdin 和完整输出、文件操作的路径、下载流的数据（StreamScanner
// 跨分片）；查到就在 alerts 里写一条 credential_leak：时间、子账号、VM、来源 chat|exec|file|download 和审计记录 ID；同一台
// VM、同一来源 60 秒内合成一条）；manager/src/admin/api-alerts.ts（GET /admin/api/alerts 回 {alerts}，每条
// {id, at, kind, vmId, vmName, subAccountId, source, detail, ...}）；tasks.md 13.1 清单第 3 条。
//
// 凭据都是测试现拼的假串（符合格式），不读任何真实凭据。
import { streamEndFrame, STREAM_MAX_DATA_BYTES } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { CLAUDE_MASK } from '../../../src/audit/redact.ts';
import { execResult, isResponse, sendRpc } from '../helpers.ts';
import {
  agentStream,
  assistantText,
  auditText,
  call,
  collectStream,
  fakeClaudeToken,
  isClientRequest,
  leakAlerts,
  mgrEvent,
  openSession,
  subOnline,
  waitAudit,
  waitLeakAlerts,
} from './helpers.ts';
import type { Rec, SubCtx } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient; ctx: SubCtx }> {
  const m = (tm = await startTestManager());
  const s = await m.adminSession();
  const ctx = await subOnline(m, s, 'alice', 'vm-a');
  expect(await leakAlerts(s), '开始时没有外泄告警').toEqual([]);
  return { m, s, ctx };
}

/** 使用端下载 path：中转端按给定的分片发 DATA，再发 END；等使用端收完。返回使用端收到的字节。 */
async function download(ctx: SubCtx, streamId: number, path: string, chunks: Buffer[]): Promise<Buffer> {
  sendRpc(ctx.c, `dl-${streamId}`, 'fs.download', { streamId, path });
  const req = await ctx.A.next(isClientRequest('fs.download'));
  const cid = req.cid as string;
  const size = chunks.reduce((n, b) => n + b.length, 0);
  ctx.A.send({ ch: 'rpc', id: req.id, result: { size, mtimeMs: 1_700_000_000_000 } });
  expect((await ctx.c.next(isResponse(`dl-${streamId}`))).error).toBeUndefined();
  for (const chunk of chunks) agentStream(ctx.A, cid, { op: 'data', streamId, data: chunk });
  agentStream(ctx.A, cid, streamEndFrame(streamId, { bytes: size }));
  const { out, last } = await collectStream(ctx.c, streamId);
  expect(last.op).toBe('end');
  return out;
}

function expectAlert(a: Rec, ctx: SubCtx, source: string): void {
  expect(a.kind).toBe('credential_leak');
  expect(a.source).toBe(source);
  expect(a.vmId).toBe(ctx.vmId);
  expect(a.vmName).toBe('vm-a');
  expect(a.subAccountId).toBe(ctx.subId);
  expect(typeof a.at).toBe('string');
  expect(a.resolvedAt).toBeNull();
  expect(a.detail?.count).toBe(1);
  expect(Array.isArray(a.detail?.auditIds)).toBe(true);
}

describe('audit-log / 订阅凭据外泄告警 / exec 读凭据文件', () => {
  test('子账号执行 exec cat ~/.claude/.credentials.json：告警页多一条，来源 exec，带这个子账号和 VM；审计里这条 exec 的输出里的凭据已打码', async () => {
    const { m, s, ctx } = await setup();
    const access = fakeClaudeToken(11, 108);
    const refresh = fakeClaudeToken(12, 108, 'sk-ant-ort01-');
    const stdout = JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: 1_800_000_000_000 } });
    await call(ctx.c, ctx.A, 'x1', 'exec', { command: 'cat ~/.claude/.credentials.json' }, { result: execResult(stdout) });

    const [alert] = await waitLeakAlerts(s, (a) => a.source === 'exec', 1, '来源为 exec 的外泄告警');
    expectAlert(alert!, ctx, 'exec');
    expect(await leakAlerts(s)).toHaveLength(1);

    const recs = await waitAudit(m, (r) => r.some((x) => x.cat === 'exec'), 'exec 的记录');
    const ex = recs.find((x) => x.cat === 'exec')!;
    expect(alert!.detail.auditIds).toContain(ex.id);
    expect(ex.command).toBe('cat ~/.claude/.credentials.json');
    expect(JSON.parse(ex.stdout.text)).toEqual({ claudeAiOauth: { accessToken: CLAUDE_MASK, refreshToken: CLAUDE_MASK, expiresAt: 1_800_000_000_000 } });
    const all = await auditText(m);
    expect(all).not.toContain(access);
    expect(all).not.toContain(refresh);
    expect(m.logLines.some((l) => l.includes(access) || l.includes(refresh))).toBe(false);
  });
});

describe('audit-log / 订阅凭据外泄告警 / 下载时跨分片', () => {
  test('下载的文件里 sk-ant-oat01-... 恰好被切在两个 64 KiB 的流帧之间：告警页多一条，来源为下载', async () => {
    const { m, s, ctx } = await setup();
    const token = fakeClaudeToken(21, 100);
    const cut = 30;
    const first = Buffer.concat([Buffer.alloc(STREAM_MAX_DATA_BYTES - cut, 'a'), Buffer.from(token.slice(0, cut), 'latin1')]);
    const second = Buffer.concat([Buffer.from(token.slice(cut), 'latin1'), Buffer.alloc(1000, 'b')]);
    expect(first.length).toBe(65536);
    // 前提：两块各自都不含完整的凭据格式
    const re = /sk-ant-[a-z]{3,8}[0-9]{2}-[A-Za-z0-9_-]{20,}/;
    expect(re.test(first.toString('latin1'))).toBe(false);
    expect(re.test(second.toString('latin1'))).toBe(false);
    const out = await download(ctx, 1, '/home/deepsea/notes.txt', [first, second]);
    expect(out.toString('latin1')).toContain(token);

    const [alert] = await waitLeakAlerts(s, (a) => a.source === 'download', 1, '来源为下载的外泄告警');
    expectAlert(alert!, ctx, 'download');
    // 路径不涉及凭据文件，不该有来源为文件的告警；一个流只告警一次
    expect((await leakAlerts(s)).map((a) => a.source)).toEqual(['download']);
    // 下载的数据不存进审计
    expect(await auditText(m)).not.toContain(token.slice(0, cut));
  });
});

describe('audit-log / 订阅凭据外泄告警 / 下载凭据文件', () => {
  test('子账号用 fs.download 下载 /home/deepsea/.claude/.credentials.json：告警页多一条，来源为文件', async () => {
    const { m, s, ctx } = await setup();
    await download(ctx, 1, '/home/deepsea/.claude/.credentials.json', [Buffer.from('{"note":"placeholder without a token"}', 'utf8')]);

    const [alert] = await waitLeakAlerts(s, (a) => a.source === 'file', 1, '来源为文件的外泄告警');
    expectAlert(alert!, ctx, 'file');
    // 内容里没有凭据格式：不该有来源为下载的告警
    expect((await leakAlerts(s)).map((a) => a.source)).toEqual(['file']);
    const recs = await waitAudit(m, (r) => r.some((x) => x.kind === 'transfer'), '下载的记录');
    expect(recs.find((x) => x.kind === 'transfer')).toMatchObject({ method: 'fs.download', path: '/home/deepsea/.claude/.credentials.json', outcome: 'completed' });
  });
});

describe('audit-log / 订阅凭据外泄告警（要求的其余部分）', () => {
  test('会话消息里出现 Claude 凭据格式：告警页多一条，来源为对话', async () => {
    const { s, ctx } = await setup();
    await openSession(ctx, 's1');
    mgrEvent(ctx.A, 's1', 1, assistantText(`token: ${fakeClaudeToken(31)}`));
    const [alert] = await waitLeakAlerts(s, (a) => a.source === 'chat', 1, '来源为对话的外泄告警');
    expectAlert(alert!, ctx, 'chat');
  });
});
