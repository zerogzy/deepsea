// 场景测试：agent-session / 按会话选择权限模式（默认模式下执行命令要先批准）、列出会话（有待回答的请求）
// 依据：openspec/changes/p1a-session-interaction/specs/agent-session/spec.md；审批的格式见 specs/session-approval/spec.md；
// design.md 决策 6、11；接口 @deepsea/protocol 的 SessionInfo（pending）、ControlRequestEvent。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  Cleanups,
  answer,
  events,
  expectNoReplayErrors,
  getSession,
  isResult,
  isToolResult,
  openSession,
  send,
  setup,
  sleep,
  subscribe,
  waitForControlRequest,
  waitForEvent,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 按会话选择权限模式 / 默认模式下执行命令要先批准', () => {
  test('default 模式下 claude 要调用 Bash：先出现审批请求；回答之前没有这次工具调用的结果，回答之后才有', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');

    const req = await waitForControlRequest(client, sid);
    expect(req.msg.request.tool_name).toBe('Bash');
    const toolUseId = req.msg.request.tool_use_id;
    expect(typeof toolUseId).toBe('string');

    // 回答之前：没有这次工具调用的结果，这一轮也没有结束
    await sleep(300);
    expect(events(client, sid).some(isToolResult(toolUseId))).toBe(false);
    expect(events(client, sid).some(isResult)).toBe(false);

    expect((await answer(client, sid, req.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    const tool = await waitForEvent(client, sid, isToolResult(toolUseId));
    expect(tool.seq).toBeGreaterThan(req.seq);
    await waitForResults(client, sid, 1);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 列出会话 / 有待回答的请求', () => {
  test('claude 等待一次工具调用的批准时 session.list：这个会话为 running，pending 为 1', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    expect((await getSession(client, sid)).pending).toBe(0);
    await send(client, sid, 'run the command');
    await waitForControlRequest(client, sid);

    const s = await getSession(client, sid);
    expect(s.state).toBe('running');
    expect(s.pending).toBe(1);
    expectNoReplayErrors(agent);
  });
});
