// 场景测试：claude-sign-in（管理端这一侧）/ 提交 code、授权的超时和取消、code 和链接不落地
// 依据：openspec/changes/p2-manager/specs/claude-sign-in/spec.md
//   「提交 code」的"授权成功""code 不含 #""code 被拒绝""claude 说 code 不完整"；
//   「授权的超时和取消」的"10 分钟超时""取消"；
//   「code 和链接不落地」的"授权一次后的记录"：日志、数据目录（含 deepsea.db 及 -wal、-shm）和审计文件里都找不到 code 和链接
//   的查询部分；审计里有 sign_in.start、sign_in.succeeded 两条管理操作（第 13 组补上审计这一半；审计记录的格式见
//   manager/src/audit/types.ts）。链接的路径部分（https://claude.ai/oauth/authorize）出现与否都不断言。
// design.md 决策 12（管理端 submit：不含 # → 400 incomplete_code、含空白控制字符或超过 4096 个字符 → 400 bad_code，都不发给
// 中转端；中转端结果的映射表：{} → 200，SIGN_IN_FAILED 的 code_rejected / incomplete_code / not_started / timeout / cancelled
// → 409 同名，no_link → 502 no_link，等不到回应 → 504 agent_timeout；成功后 awaiting_auth 转为 ready）、决策 9（submit 等 90 秒）、
// 决策 7（{error, message}，message 来自服务端的对照表）；tasks.md 11.1 清单第 1、2、4 项。
//
// "后台显示这次授权已超时"：管理端给出的 expiresAt（start.int.test.ts 断言为 10 分钟后）是页面判断超时的依据，网页那一半在第 16 组。
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import type { TestAgent, TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  incompleteTwiceScript,
  LINK_QUERY,
  procEnded,
  RECORDED_LINK,
  rejectedScript,
  successScript,
} from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { expectNotInDataDir } from '../sub-accounts/helpers.ts';
import { auditText, waitAudit } from '../audit-log/helpers.ts';
import { createVmAs, subWithVmAs, within } from '../helpers.ts';
import {
  answerSubmit,
  expectApiError,
  harness,
  isMethod,
  rawAgentFor,
  signInCancel,
  signInStart,
  signInSubmit,
  startWithRaw,
  stateOf,
  submitsSeen,
  vmWithRawAgent,
} from './helpers.ts';

const h = harness();
afterEach(() => h.teardown());

/** 规格里的 code。 */
const SPEC_CODE = 'AbCdEfGhIj#KlMnOpQrSt';
/** 授权的短期限（代替 10 分钟）。 */
const SHORT_LOGIN_MS = 300;
/** 等回放进程被结束的期限。 */
const END_DEADLINE_MS = 1500;
/** 管理端等 agent.signIn.submit 的时长（决策 9 的表）。 */
const SUBMIT_WAIT_MS = 90_000;

async function waitEnded(agent: TestAgent, i: number, what: string): Promise<void> {
  const p = agent.cli.spawns[i]!.proc;
  await within(
    (async () => {
      while (!procEnded(p)) await new Promise((r) => setTimeout(r, 10));
    })(),
    END_DEADLINE_MS,
    what,
  );
}

/** 日志行、数据目录的文件里都找不到 code（整串和 # 两边各一半），也找不到授权链接的查询部分（tasks 11.1 第 1、2 项）。 */
function expectNoTrace(m: TestManager, code: string): void {
  const [left, right] = code.split('#') as [string, string];
  const needles: Array<[string, string]> = [
    ['code', code],
    ['code 的 # 左边', left],
    ['code 的 # 右边', right],
    ['授权链接的查询部分', LINK_QUERY],
  ];
  for (const [what, needle] of needles) {
    expect(m.logLines.some((l) => l.includes(needle)), `${what}出现在管理端日志里`).toBe(false);
    expectNotInDataDir(m, needle, what);
  }
}

/** 建一台 VM，接真实中转端（给定的回放），开始授权，断言 200。 */
async function startedWithReal(
  m: TestManager,
  s: Awaited<ReturnType<typeof h.setup>>['s'],
  cli: ReturnType<typeof createCliReplay>,
  timeouts = {},
): Promise<{ vmId: string; agent: TestAgent }> {
  const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
  const agent = await h.realAgent(m, vmId, agentToken, cli, timeouts);
  const res = await signInStart(s, vmId);
  expect(res.status, `start: error=${String(res.body?.error)}`).toBe(200);
  expect(res.body.url).toBe(RECORDED_LINK);
  return { vmId, agent };
}

describe('claude-sign-in / 提交 code / 授权成功', () => {
  test('真实中转端，claude 以退出码 0 结束：返回 200；awaiting_auth 的 VM 转为 ready', async () => {
    const { m, s } = await h.setup();
    const { vmId, agent } = await startedWithReal(m, s, createCliReplay([successScript()]));
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
    const res = await signInSubmit(s, vmId, SPEC_CODE);
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(agent.cli.spawns[0]!.proc.inputs).toEqual([SPEC_CODE]);
    expect(await stateOf(s, vmId)).toBe('ready');
  });

  test('已经是 ready 的 VM 授权成功：返回 200，状态还是 ready', async () => {
    const { m, s } = await h.setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);
    const A = await rawAgentFor(m, vmId, agentToken);
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, SPEC_CODE);
    const req = await answerSubmit(A, { ok: true });
    expect(req.params).toEqual({ code: SPEC_CODE });
    expect((await resP).status).toBe(200);
    expect(await stateOf(s, vmId)).toBe('ready');
  });

  test('已经是 assigned 的 VM 授权成功：返回 200，状态还是 assigned，分配给的子账号不变', async () => {
    const { m, s } = await h.setup();
    const { vmId, agentToken, subId } = await subWithVmAs(m, s, 'alice', 'deepsea-test-pass-1', 'vm-a');
    const A = await rawAgentFor(m, vmId, agentToken);
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, SPEC_CODE);
    await answerSubmit(A, { ok: true });
    expect((await resP).status).toBe(200);
    const v = await s.get(`/admin/api/vms/${vmId}`);
    expect(v.body.state).toBe('assigned');
    expect(v.body.subAccountId).toBe(subId);
  });
});

describe('claude-sign-in / 提交 code / code 不含 #', () => {
  test('提交 AbCdEf0123456789：返回 400 incomplete_code；中转端没有收到 agent.signIn.submit', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const res = await signInSubmit(s, vmId, 'AbCdEf0123456789');
    expectApiError(res, 400, 'incomplete_code');
    expect(res.text.includes('AbCdEf0123456789')).toBe(false);

    // 之后再交一个合格的：中转端收到的第一条、也是唯一一条 submit 是这个合格的（前面那个确实没发出去，不靠等待判断）
    const okP = signInSubmit(s, vmId, SPEC_CODE);
    const req = await answerSubmit(A, { ok: true });
    expect(req.params).toEqual({ code: SPEC_CODE });
    expect((await okP).status).toBe(200);
    expect(submitsSeen(A)).toHaveLength(1);
    expect(await stateOf(s, vmId)).toBe('ready');
  });
});

describe('claude-sign-in / 提交 code / code 的格式（决策 12：含空白、控制字符或超过 4096 个字符 → 400 bad_code，不发给中转端）', () => {
  const BAD: Array<[string, string]> = [
    ['含空格', 'Ab Cd#Ef'],
    ['含换行', 'Ab#Cd\nEf'],
    ['含回车', 'Ab#Cd\rEf'],
    ['含制表符', 'Ab\tCd#Ef'],
    ['含不换行空格', 'Ab Cd#Ef'],
    ['含控制字符 BEL', 'Ab\u0007#Cd'],
    ['含 DEL', 'Ab\u007f#Cd'],
    ['超过 4096 个字符', `#${'a'.repeat(4096)}`],
  ];

  test('不合格的 code 都回 400 bad_code，响应里没有 code；中转端一条 submit 都没收到；正好 4096 个字符的照常发出', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    for (const [label, code] of BAD) {
      const res = await signInSubmit(s, vmId, code);
      expectApiError(res, 400, 'bad_code', label);
      // 响应是 JSON：按 JSON 转义后的形式找
      expect(res.text.includes(JSON.stringify(code).slice(1, -1)), `${label}：响应里有 code`).toBe(false);
    }
    const longest = `${'a'.repeat(4095)}#`;
    const okP = signInSubmit(s, vmId, longest);
    const req = await answerSubmit(A, { reason: 'code_rejected' });
    expect(req.params).toEqual({ code: longest });
    expectApiError(await okP, 409, 'code_rejected');
    expect(submitsSeen(A)).toHaveLength(1);
  });
});

describe('claude-sign-in / 提交 code / code 被拒绝', () => {
  test(`真实中转端提交 ${SPEC_CODE}，claude 打出 "That code wasn't accepted" 后以 1 退出：返回 409 code_rejected；VM 状态不变；可以重新开始授权`, async () => {
    const { m, s } = await h.setup();
    const { vmId, agent } = await startedWithReal(m, s, createCliReplay([rejectedScript()]));
    const res = await signInSubmit(s, vmId, SPEC_CODE);
    expectApiError(res, 409, 'code_rejected');
    expect(agent.cli.spawns[0]!.proc.inputs).toEqual([SPEC_CODE]);
    // 前提：回放确实打出了被拒绝的提示
    expect(agent.cli.spawns[0]!.proc.outputs.some((l) => l.includes("That code wasn't accepted"))).toBe(true);
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
    expectNoTrace(m, SPEC_CODE);

    const again = await signInStart(s, vmId);
    expect(again.status, `error=${String(again.body?.error)}`).toBe(200);
    expect(again.body.url).toBe(RECORDED_LINK);
    expect(agent.cli.spawns).toHaveLength(2);
  });
});

describe('claude-sign-in / 提交 code / claude 说 code 不完整', () => {
  test('真实中转端，claude 打出 "That doesn\'t look like the full code" 并继续等：返回 409 incomplete_code；claude 进程还在；再提交一个 code 时它照常收到', async () => {
    const { m, s } = await h.setup();
    const { vmId, agent } = await startedWithReal(m, s, createCliReplay([incompleteTwiceScript()]));
    // 两边都要足够独特：expectNoTrace 按 # 两边分别在日志、数据目录里找
    const first = 'DeepSeaIncompleteA#QwErTyUi1';
    const second = 'DeepSeaIncompleteB#QwErTyUi2';
    expectApiError(await signInSubmit(s, vmId, first), 409, 'incomplete_code');
    const p = agent.cli.spawns[0]!.proc;
    expect(procEnded(p)).toBe(false);

    expectApiError(await signInSubmit(s, vmId, second), 409, 'incomplete_code');
    expect(p.inputs).toEqual([first, second]);
    expect(p.errors).toEqual([]);
    expect(agent.cli.spawns).toHaveLength(1);
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
    expectNoTrace(m, first);
  });
});

describe('claude-sign-in / 授权的超时和取消 / 10 分钟超时', () => {
  test('真实中转端的授权期限（短时长配置）到了没有提交：claude 进程被结束；之后提交返回 409 not_started', async () => {
    const { m, s } = await h.setup();
    const { vmId, agent } = await startedWithReal(m, s, createCliReplay([rejectedScript()]), { loginMs: SHORT_LOGIN_MS });
    await waitEnded(agent, 0, 'claude ended after the sign-in timeout');
    expect(agent.cli.spawns[0]!.proc.killed).toBe(true);
    expectApiError(await signInSubmit(s, vmId, SPEC_CODE), 409, 'not_started');
    expect(agent.cli.spawns[0]!.proc.inputs).toEqual([]);
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
    expectNoTrace(m, SPEC_CODE);
  });
});

describe('claude-sign-in / 授权的超时和取消 / 取消', () => {
  test('真实中转端：取消返回 200，claude 进程被结束；之后提交返回 409 not_started', async () => {
    const { m, s } = await h.setup();
    const { vmId, agent } = await startedWithReal(m, s, createCliReplay([rejectedScript()]));
    const res = await signInCancel(s, vmId);
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    await waitEnded(agent, 0, 'claude ended after cancel');
    expect(agent.cli.spawns[0]!.proc.killed).toBe(true);
    expectApiError(await signInSubmit(s, vmId, SPEC_CODE), 409, 'not_started');
    expect(agent.cli.spawns[0]!.proc.inputs).toEqual([]);
  });
});

describe('claude-sign-in / code 和链接不落地 / 授权一次后的记录', () => {
  test(`开始授权、提交 ${SPEC_CODE} 并成功：管理端日志、数据目录和审计文件里都找不到这个 code，也找不到授权链接的查询部分；审计里有开始和成功两条记录`, async () => {
    const { m, s } = await h.setup();
    const { vmId } = await startedWithReal(m, s, createCliReplay([successScript()]));
    const res = await signInSubmit(s, vmId, SPEC_CODE);
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(await stateOf(s, vmId)).toBe('ready');
    // 前提：管理端确实写了日志
    expect(m.logLines.length).toBeGreaterThan(0);
    expectNoTrace(m, SPEC_CODE);
    // 链接也不在 VM 的详情里（只在 start 的响应里）
    const v = await s.get(`/admin/api/vms/${vmId}`);
    expect(v.text.includes(LINK_QUERY)).toBe(false);
    expect(v.text.includes(SPEC_CODE)).toBe(false);

    // 审计：开始和成功各一条管理操作（等写完再查）
    const recs = await waitAudit(
      m,
      (r) => r.some((x) => x.cat === 'admin' && x.action === 'sign_in.succeeded'),
      'sign_in.succeeded 的管理操作',
    );
    const signIn = recs.filter((x) => x.cat === 'admin' && typeof x.action === 'string' && x.action.startsWith('sign_in.'));
    expect(signIn.map((x) => x.action)).toEqual(['sign_in.start', 'sign_in.succeeded']);
    for (const x of signIn) {
      expect(x.actor?.username, x.action).toBe('admin');
      expect(x.vm?.id ?? x.target?.id, x.action).toBe(vmId);
    }
    // 审计文件里找不到 code（整串和 # 两边）和链接的查询部分；数据目录（含 deepsea.db*）在写完之后再查一遍
    const text = await auditText(m);
    expect(text.length, '前提：审计文件不是空的').toBeGreaterThan(0);
    const [left, right] = SPEC_CODE.split('#') as [string, string];
    for (const [what, needle] of [
      ['code', SPEC_CODE],
      ['code 的 # 左边', left],
      ['code 的 # 右边', right],
      ['授权链接的查询部分', LINK_QUERY],
    ] as const) {
      expect(text.includes(needle), `${what}出现在审计文件里`).toBe(false);
    }
    expectNoTrace(m, SPEC_CODE);
  });
});

describe('claude-sign-in / 提交 code / 中转端结果的映射（决策 12 的表）', () => {
  test('SIGN_IN_FAILED 的 timeout、cancelled、not_started → 409 同名；no_link → 502 no_link；message 都来自服务端的对照表', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const cases: Array<[string, number, string]> = [
      ['timeout', 409, 'timeout'],
      ['cancelled', 409, 'cancelled'],
      ['not_started', 409, 'not_started'],
      ['no_link', 502, 'no_link'],
    ];
    for (const [reason, status, error] of cases) {
      const resP = signInSubmit(s, vmId, SPEC_CODE);
      await answerSubmit(A, { reason });
      expectApiError(await resP, status, error, reason);
    }
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
  });

  test('agent.signIn.submit 等满 90 秒（假时钟）没有回应：返回 504 agent_timeout，状态不变', async () => {
    const clock = createFakeClock();
    const { m, s } = await h.setup({ clock });
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, SPEC_CODE);
    await A.next(isMethod('agent.signIn.submit'));
    await clock.advanceAsync(SUBMIT_WAIT_MS);
    expectApiError(await resP, 504, 'agent_timeout');
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
  });

  test('中转端在等结果时断开：返回 409 agent_offline', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    await startWithRaw(s, vmId, A, RECORDED_LINK);
    const resP = signInSubmit(s, vmId, SPEC_CODE);
    await A.next(isMethod('agent.signIn.submit'));
    A.terminate();
    expectApiError(await resP, 409, 'agent_offline');
  });
});
