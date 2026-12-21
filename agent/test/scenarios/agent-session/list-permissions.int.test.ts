// 场景测试：agent-session / 列出会话、P0 会话不经过工具审批
// 依据：specs/agent-session/spec.md；design.md 决策 8（permissionMode 'bypassPermissions'）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import {
  Cleanups,
  call,
  claudeMessages,
  events,
  expectNoReplayErrors,
  isDelta,
  isResult,
  openSession,
  send,
  setup,
  subscribe,
  waitForEvent,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 列出会话 / 列出会话', () => {
  test('一个空闲会话和一个正在回复的会话：返回两个会话，状态分别为 idle 和 running，各带最新事件序号', async () => {
    // 第一个会话用 single（跑完一轮后空闲），第二个用 interrupt（回复停在第一段增量之后，保持 running）
    const { agent, client } = await setup(cleanups, { claude: [loadRecording('single'), loadRecording('interrupt')] });
    const idle = await openSession(client);
    const running = await openSession(client);
    await subscribe(client, idle, 0);
    await subscribe(client, running, 0);

    await send(client, idle, 'ping');
    await waitForResults(client, idle, 1);
    await send(client, running, 'count');
    await waitForEvent(client, running, isDelta);
    expect(events(client, running).some(isResult)).toBe(false);

    const res = await call(client, 'session.list', {});
    expect(res.error).toBeUndefined();
    // 中转端在回响应之前发出的事件都已经到了：最新序号就是此刻收到的最大序号
    const upTo = client.frames.findIndex(isResponse(res.id));
    const seen = (sid: string): number =>
      Math.max(
        ...client.frames
          .slice(0, upTo)
          .filter((f) => f?.ch === 'session' && f.sid === sid)
          .map((f) => f.seq as number),
      );
    const sessions = res.result.sessions as Array<{ sid: string; state: string; lastSeq: number }>;
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        { sid: idle, state: 'idle', lastSeq: seen(idle) },
        { sid: running, state: 'running', lastSeq: seen(running) },
      ]),
    );
    expect(seen(idle)).toBeGreaterThan(0);
    expect(seen(running)).toBeGreaterThan(0);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / P0 会话不经过工具审批 / claude 调用工具', () => {
  test('claude 调用 Bash 工具：工具直接执行，客户端不会收到审批请求', async () => {
    const { agent, client } = await setup(cleanups, { claude: loadRecording('bash') });
    const sid = await openSession(client);
    await subscribe(client, sid, 0);
    await send(client, sid, 'run echo');
    await waitForResults(client, sid, 1);

    const evs = events(client, sid);
    // claude 发起了 Bash 调用，工具结果照常回来，这一轮成功结束
    const toolUse = evs
      .filter((e) => e.msg.type === 'assistant')
      .flatMap((e) => e.msg.message.content as any[])
      .find((b) => b.type === 'tool_use');
    expect(toolUse).toMatchObject({ name: 'Bash' });
    const toolResult = evs
      .filter((e) => e.msg.type === 'user')
      .flatMap((e) => (Array.isArray(e.msg.message.content) ? (e.msg.message.content as any[]) : []))
      .find((b) => b.type === 'tool_result' && b.tool_use_id === toolUse.id);
    expect(toolResult).toMatchObject({ content: 'moor-bash-ok', is_error: false });
    expect(evs.filter(isResult).at(-1)!.msg.subtype).toBe('success');
    expect(evs.map((e) => e.msg)).toEqual(claudeMessages(agent.claudes[0]!));

    // 客户端收到的只有 RPC 响应、会话事件和连接状态通知，没有任何审批请求
    for (const f of client.frames) {
      const kind = f?.ch === 'rpc' ? (f.method === undefined ? 'response' : 'request') : f?.ch === 'session' ? 'event' : f?.ch === 'ctl' ? `ctl:${f.type}` : 'other';
      expect(['response', 'event', 'ctl:agent_status']).toContain(kind);
    }
    expect(evs.some((e) => e.msg.type === 'control_request' || /permission/i.test(String(e.msg.subtype ?? '')))).toBe(false);

    // 中转端以跳过审批的权限模式启动 claude；SDK 发给 claude 的控制请求只有初始化，没有回过任何审批
    const proc = agent.claudes[0]!;
    expect(proc.spawnOptions.args.join(' ')).toMatch(/--permission-mode[= ]bypassPermissions/);
    const inputs = proc.inputs.map((l) => JSON.parse(l));
    expect(inputs.filter((o) => o.type === 'control_request').map((o) => o.request?.subtype)).toEqual(['initialize']);
    expect(inputs.filter((o) => o.type === 'control_response')).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
