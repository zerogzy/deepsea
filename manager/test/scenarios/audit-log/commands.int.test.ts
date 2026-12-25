// 场景测试：audit-log / 记录会话指令（四个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「记录会话指令」；design.md 决策 10「记录」（要记的九个方法，
// 在响应回来或请求作废时写一条：参数加结局 {ok:true}、{error:<码>} 或 {abandoned:true}；session.open 的记录带结果里的 sid；
// session.list、session.subscribe、session.pendingRequests 不记）；manager/src/audit/types.ts（kind command 的记录：
// method、sid、params、outcome、conn{identity, label}）。
//
// "批准计划时带的参数"：allowedPrompts 是 ExitPlanMode 的工具参数里的字段，批准时原样放在 updatedInput 里交回
// （docs/architecture.md 第 202 行；p1a review.md 安全2-6）。
import { afterEach, describe, expect, test } from 'vitest';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { call, commandsOf, openSession, subOnline, UUID_2, UUID_3, waitAudit } from './helpers.ts';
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

/** 指令记录的公共字段：时间、子账号、VM 和使用端连接。 */
function expectCommon(r: Rec, ctx: SubCtx, startedAt: number): void {
  expect(Date.parse(r.at)).toBeGreaterThanOrEqual(startedAt - 1000);
  expect(Date.parse(r.at)).toBeLessThanOrEqual(Date.now() + 1000);
  expect(r.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
  expect(r.sub).toEqual({ id: ctx.subId, name: 'alice' });
  expect(r.conn?.identity).toBe(`sub:${ctx.subId}`);
  expect(r.conn?.label).toBe('alice');
}

describe('audit-log / 记录会话指令 / 批准计划时带的参数', () => {
  test('session.answer 批准计划，response 里带 updatedInput（含 allowedPrompts）和 updatedPermissions：审计里这条记录的参数原样保留，结果为成功', async () => {
    const started = Date.now();
    const { m, ctx } = await setup();
    await openSession(ctx, 's1');
    const response = {
      behavior: 'allow',
      updatedInput: {
        plan: '1. 改 README\n2. 跑测试',
        allowedPrompts: [
          { tool: 'Bash', prompt: 'run tests' },
          { tool: 'Bash', prompt: 'install dependencies' },
        ],
      },
      updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    };
    const params = { sid: 's1', requestId: 'req-plan-1', response };
    const { res } = await call(ctx.c, ctx.A, 'ans-1', 'session.answer', params, { result: {} });
    expect(res.error).toBeUndefined();

    const recs = await waitAudit(m, (r) => commandsOf(r).some((x) => x.method === 'session.answer'), 'session.answer 的记录');
    const answers = commandsOf(recs).filter((x) => x.method === 'session.answer');
    expect(answers).toHaveLength(1);
    const r = answers[0]!;
    expect(r.sid).toBe('s1');
    expect(r.params).toEqual(params);
    expect(r.params.response.updatedInput.allowedPrompts).toEqual(response.updatedInput.allowedPrompts);
    expect(r.outcome).toEqual({ ok: true });
    expectCommon(r, ctx, started);
  });
});

describe('audit-log / 记录会话指令 / 开会话的新参数', () => {
  test('带 appendSystemPrompt、disabledSkills、disabledMcpServers、forkAt 开会话：审计里这条 session.open 的参数里有这四项的原值，sid 取结果里的', async () => {
    const started = Date.now();
    const { m, ctx } = await setup();
    const params = {
      cwd: '/home/deepsea/project',
      resume: UUID_2,
      forkAt: UUID_3,
      appendSystemPrompt: '回答时用中文，保持简短。',
      disabledSkills: ['pdf', 'docx'],
      disabledMcpServers: ['github', 'my-server'],
    };
    await openSession(ctx, 's-fork', params);

    const recs = await waitAudit(m, (r) => commandsOf(r).some((x) => x.method === 'session.open'), 'session.open 的记录');
    const opens = commandsOf(recs).filter((x) => x.method === 'session.open');
    expect(opens).toHaveLength(1);
    const r = opens[0]!;
    expect(r.sid).toBe('s-fork');
    expect(r.params.appendSystemPrompt).toBe(params.appendSystemPrompt);
    expect(r.params.disabledSkills).toEqual(params.disabledSkills);
    expect(r.params.disabledMcpServers).toEqual(params.disabledMcpServers);
    expect(r.params.forkAt).toBe(params.forkAt);
    expect(r.params).toEqual(params);
    expect(r.outcome).toEqual({ ok: true });
    expectCommon(r, ctx, started);
  });
});

describe('audit-log / 记录会话指令 / 停止和切换', () => {
  test('依次 setPermissionMode(bypassPermissions)、setEffort、stopTask、带 stopTasks 的 interrupt：审计里按顺序有这四条，各带参数；被拒绝的记错误码', async () => {
    const started = Date.now();
    const { m, ctx } = await setup();
    await openSession(ctx, 's1');
    const steps: Array<[string, Record<string, unknown>, { result: unknown } | { error: { code: string; message: string; data?: unknown } }]> = [
      ['session.setPermissionMode', { sid: 's1', mode: 'bypassPermissions' }, { result: {} }],
      ['session.setEffort', { sid: 's1', effort: 'high' }, { result: {} }],
      ['session.stopTask', { sid: 's1', taskId: 'task-7' }, { error: { code: 'CONTROL_FAILED', message: 'rejected', data: { reason: 'rejected' } } }],
      ['session.interrupt', { sid: 's1', stopTasks: true }, { result: {} }],
    ];
    for (const [i, [method, params, reply]] of steps.entries()) await call(ctx.c, ctx.A, `c${i}`, method, params, reply);

    const methods = steps.map(([mm]) => mm);
    const recs = await waitAudit(
      m,
      (r) => methods.every((mm) => commandsOf(r).some((x) => x.method === mm)),
      '四条指令的记录',
    );
    const got = commandsOf(recs).filter((x) => methods.includes(x.method));
    expect(got.map((x) => x.method)).toEqual(methods);
    for (const [i, [, params]] of steps.entries()) {
      expect(got[i]!.params, methods[i]).toEqual(params);
      expect(got[i]!.sid).toBe('s1');
      expectCommon(got[i]!, ctx, started);
    }
    expect(got.map((x) => x.outcome)).toEqual([{ ok: true }, { ok: true }, { error: 'CONTROL_FAILED' }, { ok: true }]);
  });

  test('指令发给中转端后中转端断开（请求作废）：记一条结局为作废的记录', async () => {
    const { m, ctx } = await setup();
    await openSession(ctx, 's1');
    ctx.c.send({ ch: 'rpc', id: 'mode-1', method: 'session.setModel', params: { sid: 's1', model: 'sonnet' } });
    await ctx.A.next((f) => f?.ch === 'rpc' && f.method === 'session.setModel');
    ctx.A.terminate();
    const recs = await waitAudit(m, (r) => commandsOf(r).some((x) => x.method === 'session.setModel'), 'session.setModel 的记录');
    const r = commandsOf(recs).find((x) => x.method === 'session.setModel')!;
    expect(r.params).toEqual({ sid: 's1', model: 'sonnet' });
    expect(r.outcome).toEqual({ abandoned: true });
  });
});

describe('audit-log / 记录会话指令 / 只读的不记', () => {
  test('调用 session.list、session.subscribe、session.pendingRequests：审计里没有这三条（之后的 session.close 照常记下，作对照）', async () => {
    const { m, ctx } = await setup();
    await openSession(ctx, 's1');
    await call(ctx.c, ctx.A, 'l1', 'session.list', {}, { result: { sessions: [] } });
    await call(ctx.c, ctx.A, 'sub1', 'session.subscribe', { sid: 's1', afterSeq: 0 }, { result: {} });
    await call(ctx.c, ctx.A, 'p1', 'session.pendingRequests', { sid: 's1' }, { result: { requests: [] } });
    await call(ctx.c, ctx.A, 'close1', 'session.close', { sid: 's1' }, { result: {} });

    const recs = await waitAudit(m, (r) => commandsOf(r).some((x) => x.method === 'session.close'), 'session.close 的记录');
    expect(commandsOf(recs).map((x) => x.method)).toEqual(['session.open', 'session.close']);
    const readOnly = ['session.list', 'session.subscribe', 'session.pendingRequests'];
    expect(recs.filter((x) => readOnly.includes(x.method))).toEqual([]);
  });
});
