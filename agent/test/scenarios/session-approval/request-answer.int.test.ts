// 场景测试：session-approval / 审批和提问请求合成为事件、回答请求
// 依据：openspec/changes/p1a-session-interaction/specs/session-approval/spec.md；design.md 决策 6、11；
// 接口 @deepsea/protocol 的 ControlRequestEvent、PermissionAnswer、MethodSpec['session.answer']。
// 「同一会话的请求 ID 不重复」要休眠又接上，在第 6 组测。
//
// 回放会核对审批回答的 behavior 和录制是否相同（allow 用 perm-allow，deny 用 perm-deny），
// 但不比 message、updatedInput 的内容，所以交给 claude 的回答从模拟进程的 inputMessages 里断言。
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { ID_PATTERN, MAX_ID_LENGTH } from '@deepsea/protocol';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  answer,
  answersGiven,
  events,
  expectNoReplayErrors,
  getSession,
  isResult,
  isSettled,
  isToolResult,
  openSession,
  recordedPermissionRequest,
  send,
  setup,
  sleep,
  subscribe,
  waitForAnswers,
  waitForControlRequest,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const COMMAND = 'mkdir moor-perm-dir && echo moor-perm-ok';

describe('session-approval / 审批和提问请求合成为事件 / 执行命令请求批准', () => {
  test('default 模式下 claude 要调用 Bash：事件流出现线上格式的 control_request，request_id 是中转端生成的合法 ID', async () => {
    const script = loadRecording('perm-allow');
    const recorded = recordedPermissionRequest(script);
    const { agent, client } = await setup(cleanups, { claude: script });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');

    const req = await waitForControlRequest(client, sid);
    expect(req.msg.type).toBe('control_request');
    expect(req.msg.request.subtype).toBe('can_use_tool');
    expect(req.msg.request.tool_name).toBe('Bash');
    expect(req.msg.request.input.command).toBe(COMMAND);
    // request_id：只由字母、数字和 . _ - 组成，首字符为字母或数字（协议的 ID_PATTERN）
    expect(typeof req.msg.request_id).toBe('string');
    expect(req.msg.request_id).toMatch(ID_PATTERN);
    expect(req.msg.request_id).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
    expect(req.msg.request_id.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
    // design.md 决策 6：请求 ID 由中转端生成，不沿用 claude 线上的 request_id
    expect(req.msg.request_id).not.toBe(recorded.request_id);

    // 格式和线上一致：tool_use_id 是这次工具调用的 ID；claude 给了权限建议和被拦的路径，分别带上；没给触发原因，不带
    expect(req.msg).toEqual({
      type: 'control_request',
      request_id: req.msg.request_id,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        input: recorded.request.input,
        tool_use_id: recorded.request.tool_use_id,
        permission_suggestions: recorded.request.permission_suggestions,
        blocked_path: recorded.request.blocked_path,
      },
    });

    // 请求待回答：claude 还没收到任何回答
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 审批和提问请求合成为事件 / 提问', () => {
  test('claude 调用 AskUserQuestion：control_request 的 tool_name 为 AskUserQuestion，input.questions 是题目数组', async () => {
    const script = loadRecording('ask-question');
    const recorded = recordedPermissionRequest(script);
    const { agent, client } = await setup(cleanups, { claude: script });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'ask me');

    const req = await waitForControlRequest(client, sid);
    expect(req.msg.request.subtype).toBe('can_use_tool');
    expect(req.msg.request.tool_name).toBe('AskUserQuestion');
    expect(Array.isArray(req.msg.request.input.questions)).toBe(true);
    expect(req.msg.request.input.questions).toEqual(recorded.request.input.questions);
    expect(req.msg.request.tool_use_id).toBe(recorded.request.tool_use_id);
    expect(req.msg.request_id).toMatch(ID_PATTERN);
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 审批和提问请求合成为事件 / 确认计划', () => {
  test('plan 模式下 claude 调用 ExitPlanMode：control_request 的 tool_name 为 ExitPlanMode，input.plan 是计划正文', async () => {
    const script = loadRecording('plan-approve');
    const recorded = recordedPermissionRequest(script);
    const { agent, client } = await setup(cleanups, { claude: script });
    const sid = await openSession(client, { permissionMode: 'plan' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'make a plan');

    const req = await waitForControlRequest(client, sid);
    expect(req.msg.request.subtype).toBe('can_use_tool');
    expect(req.msg.request.tool_name).toBe('ExitPlanMode');
    expect(typeof req.msg.request.input.plan).toBe('string');
    expect(req.msg.request.input.plan).toBe(recorded.request.input.plan);
    expect(req.msg.request_id).toMatch(ID_PATTERN);
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 允许', () => {
  test('以 {behavior:allow} 回答 Bash 请求：返回 {}；交给 claude 的是允许、updatedInput 等于原 input；随后出现工具结果并以 result 结束；pending 为 0', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);

    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    await waitForResults(client, sid, 1);
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.response.behavior).toBe('allow');
    expect(given[0]!.response.updatedInput).toEqual(req.msg.request.input);

    // 事件流在请求之后出现这次工具调用的结果，最后是 result
    const evs = events(client, sid);
    const reqIdx = evs.findIndex((e) => e.seq === req.seq);
    const toolIdx = evs.findIndex(isToolResult(req.msg.request.tool_use_id));
    expect(toolIdx).toBeGreaterThan(reqIdx);
    expect(evs.findIndex(isResult)).toBeGreaterThan(toolIdx);
    expect(evs.filter(isResult)[0]!.msg.subtype).toBe('success');

    expect((await getSession(client, sid)).pending).toBe(0);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 拒绝', () => {
  test('以 {behavior:deny,message:"denied by user"} 回答：返回 {}；交给 claude 的是拒绝、message 相同；这一轮以 result 结束', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-deny') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);

    const res = await answer(client, sid, req.msg.request_id, { behavior: 'deny', message: 'denied by user' });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    await waitForResults(client, sid, 1);
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.response.behavior).toBe('deny');
    expect(given[0]!.response.message).toBe('denied by user');
    expect(events(client, sid).filter(isResult)).toHaveLength(1);
    expect((await getSession(client, sid)).pending).toBe(0);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 回答提问', () => {
  test('以 allow + updatedInput{questions, answers} 回答 AskUserQuestion：返回 {}；交给 claude 的 updatedInput.answers 和客户端给的相同；以 result 结束', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('ask-question') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'ask me');
    const req = await waitForControlRequest(client, sid);
    const questions = req.msg.request.input.questions;
    const answers = { [questions[0].question]: 'blue' };

    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow', updatedInput: { questions, answers } });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    await waitForResults(client, sid, 1);
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.response.behavior).toBe('allow');
    expect(given[0]!.response.updatedInput.answers).toEqual(answers);
    expect(given[0]!.response.updatedInput.questions).toEqual(questions);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 批准计划并切换模式', () => {
  test('以 allow + updatedPermissions[setMode acceptEdits] 回答 ExitPlanMode：返回 {}；交给 claude 的回答带着这条 updatedPermissions；以 result 结束', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('plan-approve') });
    const sid = await openSession(client, { permissionMode: 'plan' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'make a plan');
    const req = await waitForControlRequest(client, sid);
    const updatedPermissions = [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }];

    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow', updatedPermissions });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});

    await waitForResults(client, sid, 1);
    const proc = agent.claudes[0]!;
    await waitForAnswers(proc, 1);
    const given = answersGiven(proc);
    expect(given).toHaveLength(1);
    expect(given[0]!.response.behavior).toBe('allow');
    expect(given[0]!.response.updatedPermissions).toEqual(updatedPermissions);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 回答格式不对', () => {
  test('behavior 不合法、拒绝没带 message、updatedPermissions 不是数组：都返回 BAD_REQUEST，请求仍待回答，claude 没收到回答', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const proc = agent.claudes[0]!;

    const bad: unknown[] = [
      { behavior: 'maybe' },
      { behavior: 'ALLOW' },
      {},
      { behavior: 'deny' },
      { behavior: 'deny', interrupt: true },
      { behavior: 'allow', updatedPermissions: { type: 'setMode', mode: 'acceptEdits', destination: 'session' } },
      { behavior: 'allow', updatedPermissions: 'setMode' },
    ];
    for (const response of bad) {
      const res = await answer(client, sid, req.msg.request_id, response);
      expect(res.result, `accepted ${JSON.stringify(response)}`).toBeUndefined();
      expect(res.error?.code, JSON.stringify(response)).toBe('BAD_REQUEST');
      // 请求仍待回答
      expect((await getSession(client, sid)).pending).toBe(1);
    }
    await sleep(200);
    expect(answersGiven(proc)).toEqual([]);
    expect(events(client, sid).some(isSettled(req.msg.request_id))).toBe(false);
    expect(events(client, sid).filter(isResult)).toHaveLength(0);

    // 请求仍可以用合法的回答回答
    const res = await answer(client, sid, req.msg.request_id, { behavior: 'allow' });
    expect(res.result).toEqual({});
    await waitForResults(client, sid, 1);
    await waitForAnswers(proc, 1);
    expect(answersGiven(proc)).toHaveLength(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 请求不存在', () => {
  test('用这个会话里从没出现过的 requestId 回答：返回 NO_SUCH_REQUEST，claude 没收到回答', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);

    let other = randomUUID();
    while (other === req.msg.request_id) other = randomUUID();
    const res = await answer(client, sid, other, { behavior: 'allow' });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('NO_SUCH_REQUEST');

    await sleep(200);
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    // 真正的请求不受影响，仍待回答
    expect((await getSession(client, sid)).pending).toBe(1);
    expectNoReplayErrors(agent);
  });
});

describe('session-approval / 回答请求 / 会话不存在', () => {
  test('用不存在的 sid 调用 session.answer：返回 NO_SUCH_SESSION', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);

    // 请求 ID 是真实存在的那个，只有 sid 不存在
    const res = await answer(client, 'deepsea-test-no-such-session', req.msg.request_id, { behavior: 'allow' });
    expect(res.result).toBeUndefined();
    expect(res.error?.code).toBe('NO_SUCH_SESSION');
    await sleep(200);
    expect(answersGiven(agent.claudes[0]!)).toEqual([]);
    expect((await getSession(client, sid)).pending).toBe(1);
    // 事件流里没有这个请求的结束事件
    expect(events(client, sid).some(isSettled(req.msg.request_id))).toBe(false);
    expectNoReplayErrors(agent);
  });
});
