// 场景测试：claude-sign-in（管理端这一侧）/ 开始授权、识别授权链接、重新授权时的提醒（接口部分）
// 依据：openspec/changes/p2-manager/specs/claude-sign-in/spec.md
//   「开始授权」的"拿到授权链接""VM 不在线""再点一次开始授权"；
//   「识别授权链接」的"中转端交回不合格的链接"（管理端按同样的规则再查一遍，不满足的不显示）；
//   「重新授权时的提醒」的"已分配的 VM 重新授权"接口这一半（warning 为 assigned_vm）；网页上显示提示的那一半在第 16 组。
// design.md 决策 12（管理端 start：不在线 409 agent_offline；发 agent.signIn.start；link-check 再查一遍，不合格回 502 bad_link
// 并发 agent.signIn.cancel；回 200 {url, expiresAt, warning?}，已分配的带 warning: 'assigned_vm'；管理端自己记 10 分钟的
// 期限）、决策 9（agent.signIn.start 以 cid mgr 发，管理端等 75 秒，等不到回 504 agent_timeout）、决策 7（出错的响应
// {error, message}，message 来自服务端的对照表）；tasks.md 11.1 清单第 3 项（链接不落地、不合格的不显示）。
//
// 中转端有两种：真实的 startTestAgent（claude 命令行回放录制 auth-login-rejected 等），用来看 claude 进程的参数、环境和
// "第一次启动的进程被结束"；原始连接（tm.connectAgent），测试自己读 agent.signIn.*、自己回，用来交回不合格的链接、一直不回。
import { RESERVED_CID } from '@deepsea/protocol';
import { afterEach, describe, expect, test } from 'vitest';
import { createCliReplay, createFakeClock } from '../../../../packages/test-kit/src/index.ts';
import { cliSequence, procEnded, RECORDED_LINK, rejectedScript, SECOND_LINK, secondLinkScript } from '../../../../agent/test/scenarios/claude-sign-in/derived-recordings.ts';
import { createVmAs, subWithVmAs, within } from '../helpers.ts';
import { answerStart, expectApiError, harness, isMethod, rawAgentFor, signInStart, startWithRaw, stateOf, vmWithRawAgent } from './helpers.ts';

const h = harness();
afterEach(() => h.teardown());

/** 管理端记的授权期限（规格「授权的超时和取消」：10 分钟）。 */
const SIGN_IN_WINDOW_MS = 10 * 60_000;
/** 管理端等 agent.signIn.start 的时长（决策 9 的表）。 */
const START_WAIT_MS = 75_000;
/** 等回放进程被结束的期限。 */
const END_DEADLINE_MS = 1500;

describe('claude-sign-in / 开始授权 / 拿到授权链接', () => {
  test('在线的 awaiting_auth VM：返回 200，url 为录制里的链接、expiresAt 为 10 分钟后、没有 warning；claude 的参数是 auth login --claudeai，环境里有 BROWSER', async () => {
    const clock = createFakeClock();
    const { m, s } = await h.setup({ clock });
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    const cli = createCliReplay([rejectedScript()]);
    const agent = await h.realAgent(m, vmId, agentToken, cli);
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');

    const res = await signInStart(s, vmId);
    expect(res.status, `error=${String(res.body?.error)}`).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['expiresAt', 'url']);
    expect(res.body.url).toBe(RECORDED_LINK);
    expect(res.body.expiresAt).toBe(new Date(clock.now() + SIGN_IN_WINDOW_MS).toISOString());

    expect(agent.cli.spawns).toHaveLength(1);
    expect(agent.cli.spawns[0]!.args).toEqual(['auth', 'login', '--claudeai']);
    const browser = agent.cli.spawns[0]!.env?.BROWSER;
    expect(typeof browser).toBe('string');
    expect((browser as string).length).toBeGreaterThan(0);
    // 开始授权不改状态
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
  });
});

describe('claude-sign-in / 开始授权 / VM 不在线', () => {
  test('中转端不在线的 VM（就绪的、刚建好还没连上的）：返回 409 agent_offline', async () => {
    const { m, s } = await h.setup();
    const { vmId: readyId } = await createVmAs(m, s, 'vm-ready');
    m.markReady(readyId);
    expectApiError(await signInStart(s, readyId), 409, 'agent_offline', 'ready');

    const { vmId: newId } = await createVmAs(m, s, 'vm-new');
    expectApiError(await signInStart(s, newId), 409, 'agent_offline', 'creating');
  });

  test('中转端连上过又断开的 awaiting_auth VM：返回 409 agent_offline', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
    const offline = m.waitForLog('agent_offline', (e) => e.agentId === vmId);
    A.terminate();
    await offline;
    expectApiError(await signInStart(s, vmId), 409, 'agent_offline');
    expect(await stateOf(s, vmId)).toBe('awaiting_auth');
  });
});

describe('claude-sign-in / 开始授权 / 再点一次开始授权', () => {
  test('真实中转端：第一次启动的 claude 进程被结束；第二次返回新进程打出的链接', async () => {
    const { m, s } = await h.setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    const cli = cliSequence([createCliReplay([rejectedScript()]), createCliReplay([secondLinkScript()])]);
    await h.realAgent(m, vmId, agentToken, cli);

    const first = await signInStart(s, vmId);
    expect(first.status, `error=${String(first.body?.error)}`).toBe(200);
    expect(first.body.url).toBe(RECORDED_LINK);
    const firstProc = cli.spawns[0]!.proc;

    const second = await signInStart(s, vmId);
    expect(second.status, `error=${String(second.body?.error)}`).toBe(200);
    expect(second.body.url).toBe(SECOND_LINK);
    expect(cli.spawns).toHaveLength(2);
    await within(
      (async () => {
        while (!procEnded(firstProc)) await new Promise((r) => setTimeout(r, 10));
      })(),
      END_DEADLINE_MS,
      'first claude ended',
    );
    expect(firstProc.killed).toBe(true);
    expect(procEnded(cli.spawns[1]!.proc)).toBe(false);
  });

  test('原始中转端：两次开始授权各发一次 agent.signIn.start，第二次的响应是第二次交回的链接', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    expect((await startWithRaw(s, vmId, A, RECORDED_LINK)).url).toBe(RECORDED_LINK);
    expect((await startWithRaw(s, vmId, A, SECOND_LINK)).url).toBe(SECOND_LINK);
    expect(A.frames.filter(isMethod('agent.signIn.start'))).toHaveLength(2);
  });
});

describe('claude-sign-in / 识别授权链接 / 中转端交回不合格的链接', () => {
  test('中转端回 url 为 https://evil.example.invalid/oauth/authorize：返回 502 bad_link，响应里没有这条链接；中转端收到 agent.signIn.cancel', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    const bad = 'https://evil.example.invalid/oauth/authorize';
    const resP = signInStart(s, vmId);
    await answerStart(A, bad);
    const res = await resP;
    expectApiError(res, 502, 'bad_link');
    expect(res.text.includes('evil.example.invalid')).toBe(false);
    expect(res.body.url).toBeUndefined();
    const c = await A.next(isMethod('agent.signIn.cancel'));
    expect(c.cid).toBe(RESERVED_CID);
    expect(c.params ?? {}).toEqual({});
    A.send({ ch: 'rpc', id: c.id, result: {} });
    // 不合格的链接也不进日志
    expect(m.logLines.some((l) => l.includes('evil.example.invalid'))).toBe(false);
  });

  // tasks 11.1 第 3 项：管理端独立再查，多查用户名密码、非默认端口、主机名大小写和后缀
  const BAD_LINKS: Array<[string, string]> = [
    ['主机名是后缀', 'https://claude.ai.example.invalid/oauth/authorize?deepsea-test-query'],
    ['带用户名密码', 'https://deepsea-test:pw@claude.ai/oauth/authorize?deepsea-test-query'],
    ['非默认端口', 'https://claude.ai:8443/oauth/authorize?deepsea-test-query'],
    ['主机名大写', 'https://CLAUDE.AI/oauth/authorize?deepsea-test-query'],
    ['http', 'http://claude.ai/oauth/authorize?deepsea-test-query'],
    ['路径不对', 'https://claude.ai/oauth/token?deepsea-test-query'],
    ['回调地址是本机', 'https://claude.com/cai/oauth/authorize?deepsea-test-query&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback'],
  ];

  test('中转端交回的其他不合格链接（后缀、用户名密码、端口、大小写、协议、路径、本机回调）都回 502 bad_link、不显示，各发一次 cancel', async () => {
    const { m, s } = await h.setup();
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    for (const [label, bad] of BAD_LINKS) {
      const resP = signInStart(s, vmId);
      await answerStart(A, bad);
      const res = await resP;
      expectApiError(res, 502, 'bad_link', label);
      expect(res.text.includes('deepsea-test-query'), `${label}：响应里有链接`).toBe(false);
      const c = await A.next(isMethod('agent.signIn.cancel'));
      expect(c.cid, label).toBe(RESERVED_CID);
      A.send({ ch: 'rpc', id: c.id, result: {} });
    }
    // 反例：合格的链接照常显示（确认上面的 502 不是因为别的原因）
    expect((await startWithRaw(s, vmId, A, RECORDED_LINK)).url).toBe(RECORDED_LINK);
  });
});

describe('claude-sign-in / 重新授权时的提醒 / 已分配的 VM 重新授权', () => {
  test('对 assigned 的 VM 开始授权：返回的结果里 warning 为 assigned_vm', async () => {
    const { m, s } = await h.setup();
    const { vmId, agentToken } = await subWithVmAs(m, s, 'alice', 'deepsea-test-pass-1', 'vm-a');
    const A = await rawAgentFor(m, vmId, agentToken);
    expect(await stateOf(s, vmId)).toBe('assigned');
    const body = await startWithRaw(s, vmId, A, RECORDED_LINK);
    expect(body.warning).toBe('assigned_vm');
    expect(body.url).toBe(RECORDED_LINK);
  });

  test('反例：ready 和 awaiting_auth 的 VM 开始授权，结果里没有 warning', async () => {
    const { m, s } = await h.setup();
    const { vmId: readyId, agentToken } = await createVmAs(m, s, 'vm-ready');
    m.markReady(readyId);
    const R = await rawAgentFor(m, readyId, agentToken);
    expect(await stateOf(s, readyId)).toBe('ready');
    expect('warning' in (await startWithRaw(s, readyId, R, RECORDED_LINK))).toBe(false);

    const { vmId: newId, A } = await vmWithRawAgent(m, s, 'vm-new');
    expect('warning' in (await startWithRaw(s, newId, A, RECORDED_LINK))).toBe(false);
  });
});

describe('claude-sign-in / 开始授权 / 中转端一直不回（决策 9：管理端等 75 秒）', () => {
  test('agent.signIn.start 等满 75 秒（假时钟）没有回应：返回 504 agent_timeout', async () => {
    const clock = createFakeClock();
    const { m, s } = await h.setup({ clock });
    const { vmId, A } = await vmWithRawAgent(m, s, 'vm-a');
    const resP = signInStart(s, vmId);
    await A.next(isMethod('agent.signIn.start'));
    await clock.advanceAsync(START_WAIT_MS);
    expectApiError(await resP, 504, 'agent_timeout');
  });
});
