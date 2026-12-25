// 场景测试：audit-log / 记录完整消息（两个场景）
// 依据：openspec/changes/p2-manager/specs/audit-log/spec.md「记录完整消息」；design.md 决策 10「订阅」（SDK 的 stream_event
// 不记、照样推进游标；其余写一条消息记录，带会话、序号、子账号和 VM；同一会话的同一序号只记一次）。
//
// "一轮对话"有两个用例：原始中转端手写事件（精确控制每条的类型和序号），以及真实中转端（startTestAgent）回放录制 bash
// （init、一串 stream_event、调用 Bash 的 assistant、tool_result 的 user、文字回复的 assistant、result）：使用端同时订阅，
// 审计里的消息应当正好是使用端收到的、去掉 stream_event 的那些。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, startTestAgent, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { ReceivedFrame, TestAgent, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { isResponse, mustConnectClient, sendRpc, subWithVmAs } from '../helpers.ts';
import { assistantText, messagesOf, mgrEvent, openSession, PASSWORD, resultMessage, subOnline, userMessage, UUID_1, waitAudit } from './helpers.ts';

/** 真实中转端回放一轮的期限（回放不按录制节奏等待）。 */
const REPLAY_TURN_MS = 5_000;

let tm: TestManager | undefined;
const agents: TestAgent[] = [];
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  await tm?.stop();
  tm = undefined;
});

const streamEvent = (delta: string): Record<string, unknown> => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } },
  session_id: UUID_1,
});

describe('audit-log / 记录完整消息 / 一轮对话', () => {
  test('一轮里有 system/init、若干 stream_event、assistant、工具调用的 user 消息和 result：审计里有 init、assistant、user、result 各条，没有 stream_event', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');

    const init = { type: 'system', subtype: 'init', cwd: '/home/deepsea', session_id: UUID_1, tools: ['Bash'], model: 'claude-haiku-5-5' };
    const toolUse = {
      type: 'assistant',
      message: { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls /home/deepsea' } }] },
      session_id: UUID_1,
    };
    const toolResult = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'project\nnotes.txt', is_error: false }] },
      session_id: UUID_1,
    };
    const events: Array<[number, Record<string, unknown>]> = [
      [1, init],
      [2, streamEvent('看')],
      [3, streamEvent('一下')],
      [4, toolUse],
      [5, toolResult],
      [6, streamEvent('有两个')],
      [7, assistantText('有 project 和 notes.txt 两项。', 'msg_2')],
      [8, resultMessage()],
    ];
    for (const [seq, msg] of events) mgrEvent(ctx.A, 's1', seq, msg);

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 8), 's1 的 result（序号 8）');
    const msgs = messagesOf(recs, 's1');
    expect(msgs.map((x) => x.seq)).toEqual([1, 4, 5, 7, 8]);
    expect(msgs.map((x) => x.message)).toEqual(events.filter(([, msg]) => msg.type !== 'stream_event').map(([, msg]) => msg));
    expect(recs.some((x) => x.message?.type === 'stream_event')).toBe(false);
    for (const x of msgs) {
      expect(x.vm).toEqual({ id: ctx.vmId, name: 'vm-a' });
      expect(x.sub).toEqual({ id: ctx.subId, name: 'alice' });
    }
  });

  test('真实中转端回放录制 bash：审计里 s1 的消息正好是使用端收到的事件去掉 stream_event 的部分（序号、内容都相同），其中有 system/init、assistant、user、result', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const x = await subWithVmAs(m, s, 'alice', PASSWORD, 'vm-a');
    const online = m.waitForLog('agent_online', (e) => e.agentId === x.vmId);
    const agent = await startTestAgent(m.agentTarget(x.agentToken), { claude: loadRecording('bash') });
    agents.push(agent);
    await online;
    const c = await mustConnectClient(m, await m.loginTicket('alice', PASSWORD));
    const rpc = async (id: string, method: string, params: unknown): Promise<any> => {
      sendRpc(c, id, method, params);
      const res = await c.next(isResponse(id), REPLAY_TURN_MS);
      expect(res.error, `${method}: ${JSON.stringify(res.error)}`).toBeUndefined();
      return res.result;
    };
    const { sid } = await rpc('o1', 'session.open', { permissionMode: 'bypassPermissions' });
    await rpc('sub1', 'session.subscribe', { sid, afterSeq: 0 });
    await rpc('send1', 'session.send', { sid, message: userMessage('Use the Bash tool to run: echo deepsea-bash-ok — then reply with its output only.') });

    const isEv = (f: ReceivedFrame): boolean => typeof f === 'object' && f !== null && !Buffer.isBuffer(f) && f.ch === 'session' && f.sid === sid;
    const resultFrame = await c.next((f) => isEv(f) && f.msg?.type === 'result', REPLAY_TURN_MS);
    const seen = c.frames.filter(isEv).filter((f) => (f.seq as number) <= (resultFrame.seq as number));
    // 前提：录制里确实有 stream_event、init、assistant、user
    expect(seen.some((f) => f.msg.type === 'stream_event'), '前提：使用端收到了 stream_event').toBe(true);
    const expected = seen.filter((f) => f.msg.type !== 'stream_event').map((f) => ({ seq: f.seq, message: f.msg }));

    const recs = await waitAudit(m, (r) => messagesOf(r, sid).some((y) => y.seq === resultFrame.seq), `${sid} 的 result`);
    const got = messagesOf(recs, sid)
      .filter((y) => (y.seq as number) <= (resultFrame.seq as number))
      .map((y) => ({ seq: y.seq, message: y.message }));
    expect(got).toEqual(expected);
    const types = got.map((y) => `${y.message.type}${y.message.subtype === 'init' ? '/init' : ''}`);
    for (const t of ['system/init', 'assistant', 'user', 'result']) expect(types, t).toContain(t);
    expect(types).not.toContain('stream_event');
  });
});

describe('audit-log / 记录完整消息 / 审批请求', () => {
  test('中转端发出 control_request（can_use_tool），之后又发出它的 deepsea_request_settled：两条都记在审计里', async () => {
    const m = (tm = await startTestManager());
    const s = await m.adminSession();
    const ctx = await subOnline(m, s, 'alice', 'vm-a');
    await openSession(ctx, 's1');
    const request = {
      type: 'control_request',
      request_id: 'req-perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'mkdir deepsea-perm-dir' }, tool_use_id: 'toolu_9' },
    };
    const settled = { type: 'deepsea_request_settled', request_id: 'req-perm-1', outcome: 'answered' };
    mgrEvent(ctx.A, 's1', 1, request);
    mgrEvent(ctx.A, 's1', 2, settled);

    const recs = await waitAudit(m, (r) => messagesOf(r, 's1').some((x) => x.seq === 2), 's1 的序号 2');
    expect(messagesOf(recs, 's1').map((x) => ({ seq: x.seq, message: x.message }))).toEqual([
      { seq: 1, message: request },
      { seq: 2, message: settled },
    ]);
  });
});
