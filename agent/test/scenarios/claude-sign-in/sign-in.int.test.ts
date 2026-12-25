// 场景测试：claude-sign-in（中转端这一侧）
// 依据：openspec/changes/p2-manager/specs/claude-sign-in/spec.md
//   「开始授权」的"拿到授权链接""再点一次开始授权"；
//   「识别授权链接」的"先打出别的链接""回调地址是本机"；
//   「提交 code」的"授权成功""code 被拒绝""claude 说 code 不完整"；
//   「授权的超时和取消」的"10 分钟超时""取消"；
//   「code 和链接不落地」的"授权一次后的记录"（中转端日志这一半；管理端日志、数据目录在 manager 的场景测试，审计在第 13 组）。
// design.md 决策 12（中转端：start 先结束旧的；以管道启动 `claude auth login --claudeai`，环境加 BROWSER；60 秒找不到链接
// 回 no_link 并结束进程；submit 没有进行中的授权回 not_started，code 为 1 到 4096 个字符、不含空白和控制字符，否则
// BAD_REQUEST，上一次提交还在等时 BAD_REQUEST；退出码 0 成功、非 0 code_rejected、提示不完整 incomplete_code 进程留着；
// 满 10 分钟结束进程，之后提交回 not_started；cancel 结束进程回 {}；code 和 stdout 不进日志）、决策 9（这些方法 cid 为 mgr）、
// 决策 18（claude 命令行回放；在真实录制上改出的故障脚本注明依据，见 derived-recordings.ts）；tasks.md 11.1 清单第 1、2、4、7 项。
//
// 做法：中转端用 startTestAgent 整体起来，连一个测试自己写的最小"管理端"（session-idle-reclaim/helpers.ts 的 setupDirect），
// 测试站在管理端的位置以 cid mgr 发 agent.signIn.*。claude 命令行换成回放（test-kit createCliReplay），授权期限、找链接的期限
// 用 AgentOptions.signIn.timeouts 配置的短时长，不等 60 秒、10 分钟。
//
// Linux 专有的"结束授权时整个进程组都结束""BROWSER 脚本的目录权限和清理"在 agent/test/sign-in.linux.test.ts。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import type { CliReplay, ReplayProcess, TestAgent } from '../../../../packages/test-kit/src/index.ts';
import { Cleanups, waitUntil } from '../agent-connection/helpers.ts';
import { rpc, setupDirect } from '../session-idle-reclaim/helpers.ts';
import type { AgentLink } from '../session-idle-reclaim/helpers.ts';
import type { SignInTimeouts } from '../../../src/sign-in/sign-in-manager.ts';
import {
  LINK_QUERY,
  OTHER_LINK,
  RECORDED_LINK,
  SECOND_LINK,
  cliSequence,
  heldRejectedScript,
  incompleteScript,
  incompleteTwiceScript,
  linkLocalhostScript,
  otherLinkFirstScript,
  procEnded,
  rejectedScript,
  secondLinkScript,
  successScript,
} from './derived-recordings.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 找链接的短期限（代替 60 秒）。 */
const SHORT_LINK_MS = 200;
/** 授权的短期限（代替 10 分钟）。 */
const SHORT_LOGIN_MS = 300;
/** 等回放进程被结束的期限。 */
const END_DEADLINE_MS = 1500;
/** 录制 auth-login-rejected 里写进去的 code（任意文本都能匹配录制的 in 行）。 */
const REJECTED_CODE = 'deepsea-test-AbCd#EfGh';
/** 规格「code 和链接不落地」里的 code。 */
const SPEC_CODE = 'AbCdEfGhIj#KlMnOpQrSt';

interface Env {
  agent: TestAgent;
  link: AgentLink;
  cli: CliReplay;
}

async function setup(cli: CliReplay, timeouts: Partial<SignInTimeouts> = {}): Promise<Env> {
  const { agent, link } = await setupDirect(cleanups, { claude: loadRecording('single'), cli, signIn: { timeouts } });
  return { agent, link, cli };
}

function start(e: Env) {
  return rpc(e.link, RESERVED_CID, 'agent.signIn.start', {});
}

function submit(e: Env, code: string) {
  return rpc(e.link, RESERVED_CID, 'agent.signIn.submit', { code });
}

function cancel(e: Env) {
  return rpc(e.link, RESERVED_CID, 'agent.signIn.cancel', {});
}

/** 断言 start 成功，返回 url。 */
async function startOk(e: Env): Promise<string> {
  const res = await start(e);
  expect(res.error, `agent.signIn.start failed: ${JSON.stringify(res.error)}`).toBeUndefined();
  expect(Object.keys(res.result)).toEqual(['url']);
  return res.result.url as string;
}

/** 断言以 SIGN_IN_FAILED 失败、reason 为给定值，没有 result。 */
function expectSignInFailed(res: any, reason: string): void {
  expect(res.result, `unexpected result ${JSON.stringify(res.result)}`).toBeUndefined();
  expect(res.error?.code).toBe('SIGN_IN_FAILED');
  expect(res.error?.data?.reason).toBe(reason);
}

function proc(e: Env, i: number): ReplayProcess {
  const rec = e.cli.spawns[i];
  if (rec === undefined) throw new Error(`no claude process #${i}`);
  return rec.proc;
}

async function waitEnded(p: ReplayProcess, what: string): Promise<void> {
  await waitUntil(() => procEnded(p), END_DEADLINE_MS, what);
}

/** 中转端日志里找不到这些 code，也找不到授权链接（查询部分和整条链接都查）（tasks 11.1 第 1、2 项）。 */
function expectNoSecretsInLogs(agent: TestAgent, codes: string[]): void {
  const text = JSON.stringify(agent.logs);
  for (const c of codes) expect(text.includes(c), `code（长度 ${c.length}）出现在中转端日志里`).toBe(false);
  expect(text.includes(LINK_QUERY), '授权链接的查询部分出现在中转端日志里').toBe(false);
  expect(text.includes('claude.ai/oauth'), '授权链接出现在中转端日志里').toBe(false);
}

describe('claude-sign-in / 开始授权 / 拿到授权链接', () => {
  test('url 为录制里的链接；claude 的参数是 auth login --claudeai、环境里有 BROWSER；请求和响应 cid 为 mgr', async () => {
    const e = await setup(createCliReplay([rejectedScript()]));
    expect(await startOk(e)).toBe(RECORDED_LINK);
    expect(e.cli.spawns).toHaveLength(1);
    expect(e.cli.spawns[0]!.args).toEqual(['auth', 'login', '--claudeai']);
    const browser = e.cli.spawns[0]!.env?.BROWSER;
    expect(typeof browser).toBe('string');
    expect((browser as string).length).toBeGreaterThan(0);
    // 授权还在进行：claude 进程留着等 code
    expect(procEnded(proc(e, 0))).toBe(false);
    expect(e.cli.errors).toEqual([]);
    expect(proc(e, 0).errors).toEqual([]);
  });
});

describe('claude-sign-in / 开始授权 / 再点一次开始授权', () => {
  test('第一次启动的 claude 进程被结束；返回第二个进程打出的链接', async () => {
    const e = await setup(cliSequence([createCliReplay([rejectedScript()]), createCliReplay([secondLinkScript()])]));
    expect(await startOk(e)).toBe(RECORDED_LINK);
    const first = proc(e, 0);
    expect(await startOk(e)).toBe(SECOND_LINK);
    expect(e.cli.spawns).toHaveLength(2);
    await waitEnded(first, 'first claude ended');
    expect(first.killed).toBe(true);
    expect(procEnded(proc(e, 1))).toBe(false);
    expect(e.cli.spawns[1]!.args).toEqual(['auth', 'login', '--claudeai']);
  });
});

describe('claude-sign-in / 识别授权链接 / 先打出别的链接', () => {
  test(`claude 先打出 ${OTHER_LINK}，再打出合格的链接：返回后面那条`, async () => {
    const e = await setup(createCliReplay([otherLinkFirstScript()]));
    expect(await startOk(e)).toBe(RECORDED_LINK);
    // 前提：回放确实先吐出了那条不合格的链接
    const outs = proc(e, 0).outputs;
    expect(outs.indexOf(OTHER_LINK)).toBeGreaterThanOrEqual(0);
    expect(outs.indexOf(OTHER_LINK)).toBeLessThan(outs.indexOf(RECORDED_LINK));
  });
});

describe('claude-sign-in / 识别授权链接 / 回调地址是本机', () => {
  test('只打出 redirect_uri 为 localhost 的链接：找链接的期限（短时长配置）到了回 SIGN_IN_FAILED no_link，claude 进程已结束', async () => {
    const e = await setup(createCliReplay([linkLocalhostScript()]), { linkMs: SHORT_LINK_MS });
    const t0 = Date.now();
    const res = await start(e);
    const elapsed = Date.now() - t0;
    expectSignInFailed(res, 'no_link');
    // 是等到期限才回的，不是一看到本机回调就回（node 的计时器最多早 1 毫秒）
    expect(elapsed).toBeGreaterThanOrEqual(SHORT_LINK_MS - 1);
    const p = proc(e, 0);
    // 前提：回放确实打出了带本机回调的链接
    expect(p.outputs.some((l) => l.includes('redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback'))).toBe(true);
    await waitEnded(p, 'claude ended');
    expect(p.killed).toBe(true);
    // 错误信息里没有那条链接
    expect(JSON.stringify(res.error).includes(LINK_QUERY)).toBe(false);
    expectNoSecretsInLogs(e.agent, []);
  });
});

describe('claude-sign-in / 提交 code / code 被拒绝', () => {
  test('写进 stdin 的是 code 加换行；claude 以 1 退出 → SIGN_IN_FAILED code_rejected；错误信息、日志里没有 code；之后可以重新开始授权', async () => {
    const e = await setup(createCliReplay([rejectedScript()]));
    await startOk(e);
    const res = await submit(e, REJECTED_CODE);
    expectSignInFailed(res, 'code_rejected');
    const p = proc(e, 0);
    expect(p.inputs).toEqual([REJECTED_CODE]);
    expect(p.errors).toEqual([]);
    expect(JSON.stringify(res.error).includes(REJECTED_CODE)).toBe(false);
    expectNoSecretsInLogs(e.agent, [REJECTED_CODE]);

    // 重新开始授权：起了第二个 claude 进程，照常拿到链接
    expect(await startOk(e)).toBe(RECORDED_LINK);
    expect(e.cli.spawns).toHaveLength(2);
  });
});

describe('claude-sign-in / 提交 code / claude 说 code 不完整', () => {
  test('录制 auth-login-incomplete：回 SIGN_IN_FAILED incomplete_code，claude 进程还在', async () => {
    const e = await setup(createCliReplay([incompleteScript()]));
    expect(await startOk(e)).toBe(RECORDED_LINK);
    const res = await submit(e, 'deepsea-test-incomplete');
    expectSignInFailed(res, 'incomplete_code');
    const p = proc(e, 0);
    expect(p.inputs).toEqual(['deepsea-test-incomplete']);
    expect(p.errors).toEqual([]);
    expect(procEnded(p)).toBe(false);
    expectNoSecretsInLogs(e.agent, ['deepsea-test-incomplete']);
  });

  test('再提交一个 code 时 claude 照常收到（第二次写进同一个进程的 stdin）', async () => {
    const e = await setup(createCliReplay([incompleteTwiceScript()]));
    await startOk(e);
    expectSignInFailed(await submit(e, 'deepsea-test-incomplete-1'), 'incomplete_code');
    expectSignInFailed(await submit(e, 'deepsea-test-incomplete-2'), 'incomplete_code');
    const p = proc(e, 0);
    expect(e.cli.spawns).toHaveLength(1);
    expect(p.inputs).toEqual(['deepsea-test-incomplete-1', 'deepsea-test-incomplete-2']);
    expect(p.errors).toEqual([]);
    expect(procEnded(p)).toBe(false);
  });
});

describe('claude-sign-in / 提交 code / 授权成功', () => {
  test('claude 以退出码 0 结束 → {}；之后没有进行中的授权，再提交回 not_started', async () => {
    const e = await setup(createCliReplay([successScript()]));
    await startOk(e);
    const res = await submit(e, SPEC_CODE);
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result).toEqual({});
    const p = proc(e, 0);
    expect(p.inputs).toEqual([SPEC_CODE]);
    expect(p.exitCode).toBe(0);

    expectSignInFailed(await submit(e, SPEC_CODE), 'not_started');
    expect(p.inputs).toEqual([SPEC_CODE]);
  });
});

describe('claude-sign-in / 授权的超时和取消 / 10 分钟超时', () => {
  test('授权期限（短时长配置）内没有提交：claude 进程被结束；之后提交回 not_started，什么都没写进 stdin', async () => {
    const e = await setup(createCliReplay([rejectedScript()]), { loginMs: SHORT_LOGIN_MS });
    await startOk(e);
    const p = proc(e, 0);
    await waitEnded(p, 'claude ended after the sign-in timeout');
    expect(p.killed).toBe(true);
    const res = await submit(e, REJECTED_CODE);
    expectSignInFailed(res, 'not_started');
    expect(p.inputs).toEqual([]);
    expectNoSecretsInLogs(e.agent, [REJECTED_CODE]);
  });
});

describe('claude-sign-in / 授权的超时和取消 / 取消', () => {
  test('cancel 回 {}，claude 进程被结束；之后提交回 not_started', async () => {
    const e = await setup(createCliReplay([rejectedScript()]));
    await startOk(e);
    const p = proc(e, 0);
    const res = await cancel(e);
    expect(res.error, JSON.stringify(res.error)).toBeUndefined();
    expect(res.result).toEqual({});
    await waitEnded(p, 'claude ended after cancel');
    expect(p.killed).toBe(true);
    expectSignInFailed(await submit(e, REJECTED_CODE), 'not_started');
    expect(p.inputs).toEqual([]);
  });
});

describe('claude-sign-in / 授权的超时和取消 / 没有进行中的授权时提交 code', () => {
  test('没开始过授权就提交：SIGN_IN_FAILED not_started，没有启动 claude', async () => {
    const e = await setup(createCliReplay([rejectedScript()]));
    expectSignInFailed(await submit(e, REJECTED_CODE), 'not_started');
    expect(e.cli.spawns).toHaveLength(0);
  });
});

describe('claude-sign-in / 提交 code / code 的格式（决策 12，tasks 11.1 第 4 项：code 里的换行不会多写出一行）', () => {
  const BAD_CODES: Array<[string, string]> = [
    ['空', ''],
    ['含换行', 'Ab#Cd\nEf'],
    ['含回车', 'Ab#Cd\rEf'],
    ['含空格', 'Ab Cd#Ef'],
    ['含制表符', 'Ab\tCd#Ef'],
    ['含不换行空格', 'Ab Cd#Ef'],
    ['含行分隔符 U+2028', 'Ab Cd#Ef'],
    ['含控制字符 BEL', 'Ab\u0007#Cd'],
    ['含 DEL', 'Ab\u007f#Cd'],
    ['超过 4096 个字符', `#${'a'.repeat(4096)}`],
  ];

  test('不合格的 code 都回 BAD_REQUEST，什么都没写进 stdin；错误信息里没有 code；之后合格的 code（正好 4096 个字符）照常写进去、只多一行', async () => {
    const e = await setup(createCliReplay([rejectedScript()]));
    await startOk(e);
    const p = proc(e, 0);
    for (const [label, code] of BAD_CODES) {
      const res = await submit(e, code);
      expect(res.result, label).toBeUndefined();
      expect(res.error?.code, label).toBe('BAD_REQUEST');
      if (code.length > 0) expect(JSON.stringify(res.error).includes(code.slice(-4)), `${label}：错误信息里有 code`).toBe(false);
      expect(p.inputs, label).toEqual([]);
    }
    expect(procEnded(p)).toBe(false);

    const longest = `${'a'.repeat(4095)}#`;
    expect(longest.length).toBe(4096);
    expectSignInFailed(await submit(e, longest), 'code_rejected');
    expect(p.inputs).toEqual([longest]);
    expect(p.errors).toEqual([]);
  });

  test('上一次提交还在等结果时再提交：BAD_REQUEST，第二个 code 没写进 stdin；第一次的结果照常回来', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const e = await setup(createCliReplay([heldRejectedScript(until)]));
    await startOk(e);
    const p = proc(e, 0);
    const first = submit(e, REJECTED_CODE);
    await waitUntil(() => p.inputs.length === 1, END_DEADLINE_MS, 'first code written');

    const second = await submit(e, 'deepsea-test-Second#Code');
    expect(second.result).toBeUndefined();
    expect(second.error?.code).toBe('BAD_REQUEST');
    expect(p.inputs).toEqual([REJECTED_CODE]);

    release();
    expectSignInFailed(await first, 'code_rejected');
    expect(p.inputs).toEqual([REJECTED_CODE]);
  });
});

describe('claude-sign-in / code 和链接不落地 / 授权一次后的记录', () => {
  test(`开始授权、提交 ${SPEC_CODE} 并成功后，中转端日志里找不到这个 code，也找不到授权链接的查询部分（审计在第 13 组）`, async () => {
    const e = await setup(createCliReplay([successScript()]));
    await startOk(e);
    const res = await submit(e, SPEC_CODE);
    expect(res.result).toEqual({});
    // 前提：中转端确实写了日志（否则"找不到"不说明什么）
    expect(e.agent.logs.length).toBeGreaterThan(0);
    expectNoSecretsInLogs(e.agent, [SPEC_CODE]);
    // code 只写进 stdin，不进命令行参数（tasks 11.1 第 7 项）
    expect(e.cli.spawns[0]!.args.join(' ').includes(SPEC_CODE)).toBe(false);
  });
});
