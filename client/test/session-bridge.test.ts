// session-bridge 的单元测试（tasks 10.3）：回答的写法、一轮结束的合成、事件翻译、指令映射。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MoorClient, SubscriptionHandlers } from '../../packages/client-core/src/index.ts';
import {
  alwaysRule,
  askAnswer,
  EventTranslator,
  permAnswer,
  permissionModeOf,
  planAnswer,
  SessionBridge,
  TURN_QUIET_MS,
  TurnTracker,
} from '../src/main/session-bridge.ts';
import type { BridgeOutput } from '../src/main/session-bridge.ts';

const INIT = { type: 'system', subtype: 'init', session_id: 'c0000000-0000-4000-8000-000000000001', model: 'claude-haiku-5-5' };
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'pong', total_cost_usd: 0.0123, usage: { input_tokens: 10, output_tokens: 2 }, modelUsage: {} };
const TEXT = { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'po' } } };

describe('权限模式和回答', () => {
  it('界面的权限模式映射到 permissionMode，计划模式为 plan', () => {
    expect(permissionModeOf('auto', false)).toBe('auto');
    expect(permissionModeOf('manual', false)).toBe('default');
    expect(permissionModeOf('bypass', false)).toBe('bypassPermissions');
    expect(permissionModeOf('auto', true)).toBe('plan');
    expect(permissionModeOf('__proto__' as never, false)).toBe('auto');
  });

  it('提问：选了是 allow 加 answers，跳过是 deny', () => {
    const input = { questions: [{ question: 'Q?', options: [{ label: 'A' }] }] };
    expect(askAnswer(input, { 'Q?': 'A' }, false)).toEqual({ behavior: 'allow', updatedInput: { ...input, answers: { 'Q?': 'A' } } });
    const skip = askAnswer(input, null, true);
    expect(skip.behavior).toBe('deny');
    expect(skip.behavior === 'deny' && skip.message.length > 0).toBe(true);
  });

  it('计划：批准时 setMode 取对话的基础权限模式', () => {
    const input = { plan: 'do it' };
    for (const [perm, mode] of [['auto', 'auto'], ['manual', 'default'], ['bypass', 'bypassPermissions']] as const) {
      expect(planAnswer(input, true, '', perm)).toEqual({ behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] });
    }
    const no = planAnswer(input, false, '改成两步', 'auto');
    expect(no.behavior).toBe('deny');
    expect(no.behavior === 'deny' && no.message).toContain('改成两步');
  });

  it('alwaysRule：Bash 带特殊字符认整条命令，否则取前两个词；其他工具放行这一类', () => {
    expect(alwaysRule('Bash', { command: 'cd /tmp && ls' })).toEqual({ toolName: 'Bash', ruleContent: 'cd /tmp && ls' });
    expect(alwaysRule('Bash', { command: 'git status --short' })).toEqual({ toolName: 'Bash', ruleContent: 'git status:*' });
    expect(alwaysRule('Bash', { command: 'ls -la' })).toEqual({ toolName: 'Bash', ruleContent: 'ls -la' });
    expect(alwaysRule('Bash', { command: '  ' })).toBeNull();
    expect(alwaysRule('Write', { file_path: '/a' })).toEqual({ toolName: 'Write' });
  });

  it('审批：总是允许时带一条 addRules，拒绝带说明', () => {
    const input = { command: 'echo a && echo b' };
    expect(permAnswer('Bash', input, true, true)).toEqual({
      behavior: 'allow',
      updatedInput: input,
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo a && echo b' }], behavior: 'allow', destination: 'session' }],
    });
    expect(permAnswer('Bash', input, true, false)).toEqual({ behavior: 'allow', updatedInput: input });
    expect(permAnswer('Bash', input, false, false).behavior).toBe('deny');
  });
});

describe('TurnTracker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function tracker(): { t: TurnTracker; log: string[] } {
    const log: string[] = [];
    const t = new TurnTracker({ onEnd: () => log.push('end'), onTurn: () => log.push('turn') });
    return { t, log };
  }

  it('result 之后安静满 3 秒才结束', () => {
    const { t, log } = tracker();
    t.begin();
    t.onEvent(INIT, 0, 0);
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(TURN_QUIET_MS - 1);
    expect(log).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(log).toEqual(['end']);
    expect(t.inTurn).toBe(false);
  });

  it('3 秒计时被新的事件重置', () => {
    const { t, log } = tracker();
    t.begin();
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(2000);
    t.onEvent({ type: 'system', subtype: 'session_state_changed' }, 0, 0);
    vi.advanceTimersByTime(2000);
    expect(log).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(log).toEqual(['end']);
  });

  it('计时期间看到 system/init 取消计时，这一轮接着算', () => {
    const { t, log } = tracker();
    t.begin();
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(1000);
    t.onEvent(INIT, 0, 0);
    vi.advanceTimersByTime(10_000);
    expect(log).toEqual([]);
    expect(t.inTurn).toBe(true);
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(log).toEqual(['end']);
  });

  it('有待回答的请求或在跑的后台任务时不计时', () => {
    const { t, log } = tracker();
    t.begin();
    t.onEvent(RESULT, 1, 0);
    vi.advanceTimersByTime(10_000);
    t.onEvent({ type: 'moor_request_settled' }, 0, 2);
    vi.advanceTimersByTime(10_000);
    expect(log).toEqual([]);
    t.onEvent({ type: 'system', subtype: 'background_tasks_changed' }, 0, 0);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(log).toEqual(['end']);
  });

  it('结束之后又看到 system/init 先发 turn', () => {
    const { t, log } = tracker();
    t.begin();
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    t.onEvent(INIT, 0, 0);
    expect(log).toEqual(['end', 'turn']);
    expect(t.inTurn).toBe(true);
  });

  it('不在一轮中时的 result 不计时；dispose 之后不再回调', () => {
    const { t, log } = tracker();
    t.onEvent(RESULT, 0, 0);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(log).toEqual([]);
    t.begin();
    t.onEvent(RESULT, 0, 0);
    t.dispose();
    vi.advanceTimersByTime(TURN_QUIET_MS);
    t.onEvent(INIT, 0, 0);
    expect(log).toEqual([]);
  });
});

describe('EventTranslator', () => {
  it('审批、提问、计划请求翻译成卡片，记下原参数；settled 后删掉', () => {
    const tr = new EventTranslator();
    const perm = tr.translate({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 'tu1' } });
    expect(perm).toEqual([{ type: 'perm', requestId: 'r1', toolId: 'tu1', name: 'Bash', input: { command: 'ls' }, reason: '' }]);
    const ask = tr.translate({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Q' }] }, tool_use_id: 'tu2' } });
    expect(ask[0]).toMatchObject({ type: 'ask', requestId: 'r2', questions: [{ question: 'Q' }] });
    const plan = tr.translate({ type: 'control_request', request_id: 'r3', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'P' }, tool_use_id: 'tu3' } });
    expect(plan[0]).toMatchObject({ type: 'plan', requestId: 'r3', plan: 'P' });
    expect([...tr.requests.keys()]).toEqual(['r1', 'r2', 'r3']);
    expect(tr.translate({ type: 'moor_request_settled', request_id: 'r1', outcome: 'answered' })).toEqual([]);
    expect([...tr.requests.keys()]).toEqual(['r2', 'r3']);
  });

  it('后台任务：background_tasks_changed 给出在跑的任务，结束通知也算结束', () => {
    const tr = new EventTranslator();
    tr.translate({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1' }, { task_id: 'b2' }] });
    expect([...tr.runningTasks]).toEqual(['b1', 'b2']);
    const ev = tr.translate({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed', output_file: '/tmp/x/b1.output', summary: 'done' });
    expect(ev[0]).toMatchObject({ type: 'task', subtype: 'task_notification', taskId: 'b1', status: 'completed' });
    expect([...tr.runningTasks]).toEqual(['b2']);
    expect(tr.tasks.get('b1')?.outputFile).toBe('/tmp/x/b1.output');
    tr.translate({ type: 'system', subtype: 'task_updated', task_id: 'b2', patch: { status: 'killed' } });
    expect(tr.runningTasks.size).toBe(0);
  });

  it('result：花费、结果；停止后不当成出错', () => {
    const tr = new EventTranslator({ explainResultError: (t) => `说明：${t}` });
    const evs = tr.translate(RESULT);
    expect(evs.find((e) => e.type === 'usage')).toMatchObject({ cost: 0.0123 });
    expect(evs.find((e) => e.type === 'result')).toMatchObject({ isError: false, text: 'pong' });
    const err = tr.translate({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' });
    expect(err.find((e) => e.type === 'result')).toMatchObject({ isError: true, text: '说明：boom' });
    tr.stopped = true;
    expect(tr.translate({ type: 'result', subtype: 'error_during_execution', is_error: true }).some((e) => e.type === 'result')).toBe(false);
  });

  it('文字、思考、init、工具调用和结果、子助手、被省略的消息', () => {
    const tr = new EventTranslator();
    expect(tr.translate(TEXT)).toEqual([{ type: 'text', text: 'po' }]);
    expect(tr.translate({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } })).toEqual([{ type: 'thinkdelta', text: 'hmm' }]);
    expect(tr.translate(INIT)[0]).toMatchObject({ type: 'init', claudeId: INIT.session_id, model: INIT.model });
    expect(tr.claudeSessionId).toBe(INIT.session_id);
    expect(tr.translate({ type: 'assistant', uuid: 'u1', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } })).toEqual([
      { type: 'anchor', uuid: 'u1' },
      { type: 'tool', id: 't1', name: 'Bash', input: { command: 'ls' } },
    ]);
    expect(tr.translate({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } })).toEqual([
      { type: 'tool_result', id: 't1', isError: false, preview: 'a.txt', model: null },
    ]);
    expect(tr.translate({ type: 'assistant', parent_tool_use_id: 't9', message: { content: [{ type: 'text', text: 'sub' }] } })).toEqual([
      { type: 'sub', parent: 't9', ev: { type: 'text', text: 'sub' } },
    ]);
    expect(tr.translate({ type: 'moor_event_omitted', reason: 'too_large', bytes: 9 })).toEqual([{ type: 'notice', kind: 'omitted' }]);
  });
});

// ---------- SessionBridge ----------

interface Call {
  method: string;
  params: Record<string, unknown>;
}

class FakeClient {
  calls: Call[] = [];
  subs: Array<{ sid: string; afterSeq: number; handlers: SubscriptionHandlers; closed: boolean }> = [];
  sessions: Array<{ sid: string; state: string; lastSeq: number; claudeSessionId: string }> = [];
  fail: Record<string, Error> = {};
  private n = 0;
  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    if (this.fail[method]) throw this.fail[method];
    if (method === 'session.open') {
      const sid = `s${++this.n}`;
      return { sid, claudeSessionId: `c${this.n}`, attached: false };
    }
    if (method === 'session.list') return { sessions: this.sessions };
    return {};
  }
  subscribe(sid: string, afterSeq: number, handlers: SubscriptionHandlers) {
    const rec = { sid, afterSeq, handlers, closed: false };
    this.subs.push(rec);
    return { sid, lastSeq: afterSeq, ready: Promise.resolve(), close: () => (rec.closed = true) };
  }
  /** 给最近一个没关的订阅推事件。 */
  push(...msgs: Array<Record<string, unknown>>): void {
    const sub = [...this.subs].reverse().find((s) => !s.closed);
    if (!sub) throw new Error('没有订阅');
    for (const m of msgs) sub.handlers.onEvent(++sub.afterSeq, m);
  }
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}

function bridge(): { fake: FakeClient; b: SessionBridge; out: BridgeOutput[]; types: () => string[] } {
  const fake = new FakeClient();
  const out: BridgeOutput[] = [];
  const b = new SessionBridge({ emit: (o) => out.push(o) });
  b.setClient(fake as unknown as MoorClient);
  return { fake, b, out, types: () => out.map((o) => o.ev.type).filter((t) => t !== 'toks') };
}

const RUN = { sessionId: 'local1', prompt: 'ping', cwd: '/home/u/w', perm: 'manual' as const, plan: false };

describe('SessionBridge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('第一条消息：session.open 带所选设置，订阅成功后 session.send', async () => {
    const { fake, b, out } = bridge();
    const r = await b.run({ ...RUN, model: 'haiku', effort: 'low', appendSystemPrompt: '说中文', disabledSkills: ['pdf'], disabledMcpServers: ['moor-mcp'] });
    expect(r).toEqual({ sid: 's1', claudeSessionId: 'c1', opened: true });
    expect(fake.methods()).toEqual(['session.open', 'session.send']);
    expect(fake.calls[0]!.params).toEqual({ cwd: '/home/u/w', permissionMode: 'default', model: 'haiku', effort: 'low', appendSystemPrompt: '说中文', disabledSkills: ['pdf'], disabledMcpServers: ['moor-mcp'] });
    expect(fake.subs.map((s) => [s.sid, s.afterSeq])).toEqual([['s1', 0]]);
    expect(fake.calls[1]!.params).toEqual({ sid: 's1', message: { type: 'user', message: { role: 'user', content: 'ping' } } });
    expect(out[0]).toEqual({ sessionId: 'local1', ev: { type: 'bound', sid: 's1', claudeSessionId: 'c1' } });
  });

  it('计划模式开会话时 permissionMode 为 plan；分叉带 resume 和 forkAt', async () => {
    const { fake, b } = bridge();
    await b.run({ ...RUN, perm: 'auto', plan: true, fork: { from: 'c-from', at: 'u-at' } });
    expect(fake.calls[0]!.params).toMatchObject({ permissionMode: 'plan', resume: 'c-from', forkAt: 'u-at' });
  });

  it('已有会话的直接 session.send；本机记着的会话还在时接着用，不再 open', async () => {
    const { fake, b } = bridge();
    await b.run(RUN);
    await b.run({ ...RUN, prompt: 'again' });
    expect(fake.methods()).toEqual(['session.open', 'session.send', 'session.send']);

    const other = bridge();
    other.fake.sessions = [{ sid: 'old', state: 'idle', lastSeq: 7, claudeSessionId: 'c-old' }];
    const r = await other.b.run({ ...RUN, moorSid: 'old', lastSeq: 5 });
    expect(r.opened).toBe(false);
    expect(other.fake.methods()).toEqual(['session.list', 'session.send']);
    expect(other.fake.subs.map((s) => [s.sid, s.afterSeq])).toEqual([['old', 5]]);
  });

  it('本机记着的会话已经没了：以 claude 的对话 ID resume 重新开', async () => {
    const { fake, b } = bridge();
    fake.sessions = [{ sid: 'gone', state: 'ended', lastSeq: 3, claudeSessionId: 'c-gone' }];
    const r = await b.run({ ...RUN, moorSid: 'gone', resume: 'c-gone' });
    expect(r.opened).toBe(true);
    expect(fake.methods()).toEqual(['session.list', 'session.open', 'session.send']);
    expect(fake.calls[1]!.params).toMatchObject({ resume: 'c-gone' });
  });

  it('一轮的事件翻译后发给界面，带事件序号；result 后安静 3 秒发 end', async () => {
    const { fake, b, out, types } = bridge();
    await b.run(RUN);
    fake.push(INIT, TEXT, RESULT);
    expect(b.alive()).toEqual(['local1']);
    expect(types()).toEqual(['bound', 'init', 'text', 'usage', 'result']);
    expect(out.find((o) => o.ev.type === 'text')!.seq).toBe(2);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(types().at(-1)).toBe('end');
    expect(b.alive()).toEqual([]);
  });

  it('中途插话不另算一轮：两次 session.send 同一个 sid，只发一次 end', async () => {
    const { fake, b, types } = bridge();
    await b.run(RUN);
    fake.push(INIT, TEXT);
    await b.input('local1', '再加一句');
    fake.push(TEXT, RESULT, INIT, TEXT, RESULT);
    vi.advanceTimersByTime(TURN_QUIET_MS * 3);
    const sends = fake.calls.filter((c) => c.method === 'session.send');
    expect(sends.map((c) => c.params.sid)).toEqual(['s1', 's1']);
    expect(types().filter((t) => t === 'end' || t === 'turn')).toEqual(['end']);
  });

  it('claude 自己开的新一轮：end 之后的 init 前先发 turn', async () => {
    const { fake, b, types } = bridge();
    await b.run(RUN);
    fake.push(INIT, RESULT);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    fake.push(INIT, TEXT, RESULT);
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(types()).toEqual(['bound', 'init', 'usage', 'result', 'end', 'turn', 'init', 'text', 'usage', 'result', 'end']);
  });

  it('回答卡片：session.answer 的写法；本窗口回答的 settled 带 byMe', async () => {
    const { fake, b, out } = bridge();
    await b.run({ ...RUN, perm: 'auto', plan: true });
    fake.push(
      INIT,
      { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'a && b' }, tool_use_id: 't1' } },
      { type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'P' }, tool_use_id: 't2' } },
      { type: 'control_request', request_id: 'r3', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'x' }, tool_use_id: 't3' } },
    );
    await b.answerPerm('local1', 'r1', true, true);
    await b.answerPlan('local1', 'r2', true, '');
    const answers = fake.calls.filter((c) => c.method === 'session.answer').map((c) => c.params);
    expect(answers[0]).toEqual({ sid: 's1', requestId: 'r1', response: permAnswer('Bash', { command: 'a && b' }, true, true) });
    expect(answers[1]).toMatchObject({ requestId: 'r2', response: { behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'auto', destination: 'session' }] } });
    fake.push(
      { type: 'moor_request_settled', request_id: 'r1', outcome: 'answered' },
      { type: 'moor_request_settled', request_id: 'r3', outcome: 'answered' },
      { type: 'moor_request_settled', request_id: 'r2', outcome: 'cancelled' },
    );
    expect(out.filter((o) => o.ev.type === 'settled').map((o) => o.ev)).toEqual([
      { type: 'settled', requestId: 'r1', outcome: 'answered', byMe: true },
      { type: 'settled', requestId: 'r3', outcome: 'answered', byMe: false },
      { type: 'settled', requestId: 'r2', outcome: 'cancelled', byMe: false },
    ]);
    await expect(b.answerPerm('local1', 'r3', true, false)).rejects.toThrow('失效');
  });

  it('切换权限模式后，批准计划用新的基础权限模式', async () => {
    const { fake, b } = bridge();
    await b.run({ ...RUN, perm: 'auto', plan: true });
    await b.setPermissionMode('local1', 'bypass', true);
    expect(fake.calls.at(-1)).toEqual({ method: 'session.setPermissionMode', params: { sid: 's1', mode: 'plan' } });
    fake.push({ type: 'control_request', request_id: 'r9', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'P' } } });
    await b.answerPlan('local1', 'r9', true, '');
    expect(fake.calls.at(-1)!.params).toMatchObject({ response: { updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] } });
  });

  it('停止：session.interrupt 带 stopTasks，返回后发 stopped；之后的错误 result 不显示', async () => {
    const { fake, b, types } = bridge();
    await b.run(RUN);
    fake.push(INIT, TEXT);
    await b.stop('local1');
    expect(fake.calls.at(-1)).toEqual({ method: 'session.interrupt', params: { sid: 's1', stopTasks: true } });
    fake.push({ type: 'result', subtype: 'error_during_execution', is_error: true });
    vi.advanceTimersByTime(TURN_QUIET_MS);
    expect(types()).toEqual(['bound', 'init', 'text', 'stopped', 'end']);
  });

  it('不在一轮中时停止：不发 interrupt，让界面强制收尾', async () => {
    const { fake, b, out } = bridge();
    await b.stop('nope');
    expect(fake.calls).toEqual([]);
    expect(out).toEqual([{ sessionId: 'nope', ev: { type: 'forceEnd' } }]);
  });

  it('切换模型、effort、停掉后台任务映射到对应的 RPC；没开会话时不发', async () => {
    const { fake, b } = bridge();
    await b.setModel('local1', 'sonnet');
    expect(fake.calls).toEqual([]);
    await b.run(RUN);
    await b.setModel('local1', 'sonnet');
    await b.setModel('local1', null);
    await b.setEffort('local1', 'high');
    await b.stopTask('local1', 'b1');
    expect(fake.calls.slice(2)).toEqual([
      { method: 'session.setModel', params: { sid: 's1', model: 'sonnet' } },
      { method: 'session.setModel', params: { sid: 's1' } },
      { method: 'session.setEffort', params: { sid: 's1', effort: 'high' } },
      { method: 'session.stopTask', params: { sid: 's1', taskId: 'b1' } },
    ]);
  });

  it('session.send 失败：这一轮没开始', async () => {
    const { fake, b } = bridge();
    fake.fail['session.send'] = new Error('disconnected');
    await expect(b.run(RUN)).rejects.toThrow('disconnected');
    expect(b.alive()).toEqual([]);
  });

  it('会话结束（claude 退出）：立即收尾，下次发消息重新开', async () => {
    const { fake, b, types } = bridge();
    await b.run(RUN);
    fake.push(INIT, { type: 'moor_session_state', state: 'ended', reason: 'claude_exited' });
    expect(types().at(-1)).toBe('end');
    await b.run({ ...RUN, resume: 'c1' });
    expect(fake.methods().filter((m) => m === 'session.open')).toHaveLength(2);
  });

  it('订阅的缺口发 notice gap；输出 token 计数节流发出', async () => {
    const { fake, b, out } = bridge();
    await b.run(RUN);
    fake.subs[0]!.handlers.onGap?.(5);
    expect(out.at(-1)!.ev).toEqual({ type: 'notice', kind: 'gap' });
    fake.push(TEXT, TEXT);
    expect(out.some((o) => o.ev.type === 'toks')).toBe(false);
    vi.advanceTimersByTime(200);
    expect(out.filter((o) => o.ev.type === 'toks').map((o) => o.ev)).toEqual([{ type: 'toks', n: 1 }]);
  });

  it('退出登录（换客户端）：关掉订阅，不停会话', async () => {
    const { fake, b } = bridge();
    await b.run(RUN);
    b.setClient(null);
    expect(fake.subs[0]!.closed).toBe(true);
    expect(fake.methods()).not.toContain('session.interrupt');
    expect(fake.methods()).not.toContain('session.close');
    await expect(b.run(RUN)).rejects.toThrow('还没有登录');
  });
});
