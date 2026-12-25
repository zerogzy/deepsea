// 场景测试：agent-session / 列出会话、按会话选择权限模式（跳过审批模式、不带权限模式）
// 依据：p1a-session-interaction 的 delta spec（agent-session）；p1a design.md 决策 8（不带 permissionMode 时显式用 auto）、
// 决策 11（回放规则）。「默认模式下执行命令要先批准」「有待回答的请求」在第 5 组测，dormant 会话在第 6 组测。
import { afterEach, describe, expect, test } from 'vitest';
import { argValue, createReplaySpawnSequence, loadRecording } from '../../../../packages/test-kit/src/index.ts';
import { isResponse } from '../../../../manager/test/scenarios/helpers.ts';
import {
  Cleanups,
  call,
  claudeMessages,
  events,
  expectNewSessionResult,
  expectNoReplayErrors,
  getSession,
  isDelta,
  isResult,
  listed,
  openSession,
  send,
  setup,
  subscribe,
  waitForEvent,
  waitForResults,
  waitUntil,
} from '../session-helpers.ts';
import type { ListedSession } from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('agent-session / 列出会话 / 列出会话', () => {
  test('一个空闲会话和一个正在回复的会话：返回两个会话，状态分别为 idle 和 running，各带最新事件序号、claudeSessionId 和 pending（dormant 会话在第 6 组测）', async () => {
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
    const sessions = res.result.sessions as ListedSession[];
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(
      expect.arrayContaining([
        listed(idle, 'idle', seen(idle)),
        listed(running, 'running', seen(running)),
      ]),
    );
    expect(seen(idle)).toBeGreaterThan(0);
    expect(seen(running)).toBeGreaterThan(0);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按会话选择权限模式 / 跳过审批模式', () => {
  test('以 bypassPermissions 打开，claude 调用 Bash：事件流里没有审批请求，直接出现工具调用的结果，这一轮正常结束', async () => {
    // bash 录制：跳过审批模式下的一轮 Bash（claude 不请求批准）
    const seq = createReplaySpawnSequence([loadRecording('bash')]);
    const { agent, client } = await setup(cleanups, { claude: seq });
    const sid = await openSession(client, { permissionMode: 'bypassPermissions' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run echo');
    await waitForResults(client, sid, 1);

    const evs = events(client, sid);
    // claude 发起了 Bash 调用，工具结果直接回来，这一轮成功结束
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

    // 事件流里没有审批请求（session-approval 的审批请求是 type 为 control_request 的事件），也没有作废/回答的通知
    expect(evs.some((e) => e.msg.type === 'control_request')).toBe(false);
    expect(evs.some((e) => e.msg.type === 'deepsea_request_settled')).toBe(false);
    // 也没有别的和审批有关的事件
    expect(evs.some((e) => /permission/i.test(String(e.msg.subtype ?? '')))).toBe(false);
    // 客户端收到的只有 RPC 响应、会话事件和连接状态通知
    for (const f of client.frames) {
      const kind = f?.ch === 'rpc' ? (f.method === undefined ? 'response' : 'request') : f?.ch === 'session' ? 'event' : f?.ch === 'ctl' ? `ctl:${f.type}` : 'other';
      expect(['response', 'event', 'ctl:agent_status']).toContain(kind);
    }

    // claude 以跳过审批的权限模式启动；SDK 发给 claude 的控制请求只有初始化，没有回过任何审批
    expect(seq.spawns).toHaveLength(1);
    expect(argValue(seq.spawns[0]!.args, '--permission-mode')).toBe('bypassPermissions');
    const inputs = seq.spawns[0]!.proc.inputMessages;
    expect(inputs.filter((o) => o?.type === 'control_request').map((o) => o!.request?.subtype)).toEqual(['initialize']);
    expect(inputs.filter((o) => o?.type === 'control_response')).toEqual([]);
    // 列表里没有待回答的请求
    expect(await getSession(client, sid)).toMatchObject({ state: 'idle', pending: 0 });
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});

describe('agent-session / 按会话选择权限模式 / 不带权限模式', () => {
  test('session.open 不带 permissionMode（不带 params，或 params 里没有这一项）：中转端显式以 auto 启动 claude', async () => {
    // auto-default 录制：显式传 auto 时的一轮 Bash（回放不比权限模式参数）
    const seq = createReplaySpawnSequence([loadRecording('auto-default'), loadRecording('auto-default')]);
    const { agent, client } = await setup(cleanups, { claude: seq });

    const res = await call(client, 'session.open');
    expect(res.error).toBeUndefined();
    const a = expectNewSessionResult(res.result);
    const b = await openSession(client, { model: 'haiku' });

    // claude 在开会话时启动（接口：session.open 启动一次 query()）
    await waitUntil(() => seq.spawns.length >= 2, 5000, 'two claude spawns');
    for (const s of seq.spawns) expect(argValue(s.args, '--permission-mode')).toBe('auto');

    // 会话照常可用：跑一轮，没有审批请求
    await subscribe(client, a, 0);
    await send(client, a, 'run echo');
    await waitForResults(client, a, 1);
    expect(events(client, a).filter(isResult).at(-1)!.msg.subtype).toBe('success');
    expect(events(client, a).some((e) => e.msg.type === 'control_request')).toBe(false);
    expect((await getSession(client, b)).state).toBe('idle');
    expect(seq.spawns).toHaveLength(2);
    expect(seq.errors).toEqual([]);
    expectNoReplayErrors(agent);
  });
});
