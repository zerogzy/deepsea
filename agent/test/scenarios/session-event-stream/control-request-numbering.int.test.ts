// 场景测试：session-event-stream / 事件原样转发 / 合成的审批请求和 claude 的消息一样编号
// 依据：openspec/changes/p1a-session-interaction/specs/session-event-stream/spec.md（MODIFIED「事件原样转发」）、
// specs/session-approval/spec.md；design.md 决策 6；接口 @deepsea/protocol 的 ControlRequestEvent。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../packages/test-kit/src/index.ts';
import {
  CLIENT,
  Cleanups,
  answer,
  claudeMessages,
  events,
  expectConsecutive,
  expectNoReplayErrors,
  getSession,
  isControlRequest,
  isDeepSea,
  isToolResult,
  openSession,
  send,
  setup,
  subscribe,
  waitForControlRequest,
  waitForResults,
} from '../session-helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('session-event-stream / 事件原样转发 / 合成的审批请求和 claude 的消息一样编号', () => {
  test('control_request 和 claude 的消息按产生的先后连续编号；以 afterSeq 0 重新订阅时同样补发，序号相同', async () => {
    const { gw, agent, client } = await setup(cleanups, { claude: loadRecording('perm-allow') });
    const sid = await openSession(client, { permissionMode: 'default' });
    await subscribe(client, sid, 0);
    await send(client, sid, 'run the command');
    const req = await waitForControlRequest(client, sid);
    const proc = agent.claudes[0]!;

    // 按产生的先后：claude 在审批请求之前吐出的消息都排在它前面，序号紧接着
    const outIdx = proc.outputs.findIndex((l) => {
      const o = JSON.parse(l);
      return o.type === 'control_request' && o.request?.subtype === 'can_use_tool';
    });
    expect(outIdx).toBeGreaterThan(0);
    const before = claudeMessages({ outputs: proc.outputs.slice(0, outIdx) } as typeof proc);
    expect(before.length).toBeGreaterThan(0);
    const evsBefore = events(client, sid).filter((e) => e.seq < req.seq);
    expect(evsBefore.map((e) => e.msg)).toEqual(before);
    expectConsecutive([...evsBefore, req], 1);
    // 待回答时 lastSeq 就是这条请求的序号
    expect((await getSession(client, sid)).lastSeq).toBe(req.seq);

    expect((await answer(client, sid, req.msg.request_id, { behavior: 'allow' })).result).toEqual({});
    await waitForResults(client, sid, 1);
    const all = events(client, sid);
    expectConsecutive(all, 1);
    expect(all.filter(isControlRequest)).toEqual([req]);
    // 回答之后的 claude 消息（工具结果等）排在请求之后
    const tool = all.find(isToolResult(req.msg.request.tool_use_id))!;
    expect(tool).toBeDefined();
    expect(tool.seq).toBeGreaterThan(req.seq);
    // 合成的 control_request 不是 deepsea_ 事件，但和 claude 的消息共用同一套序号
    expect(isDeepSea(req)).toBe(false);

    // 补发：另一条连接以 afterSeq 0 订阅，收到同样的 control_request，序号相同
    const c2 = await gw.connectClient(CLIENT);
    await subscribe(c2, sid, 0);
    await waitForResults(c2, sid, 1);
    const replayed = events(c2, sid);
    expect(replayed).toEqual(all);
    expect(replayed.filter(isControlRequest)).toEqual([req]);

    // 同一条连接重新以 afterSeq 0 订阅，同样补发
    const mark = client.frames.length;
    await subscribe(client, sid, 0);
    await waitForResults(client, sid, 1, { from: mark });
    const again = events(client, sid, mark);
    expect(again).toEqual(all);
    expectNoReplayErrors(agent);
  });
});
