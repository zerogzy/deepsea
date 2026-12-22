// SDK 验证和录制（p0-relay-poc design.md 决策 8、15；p1a-session-interaction design.md 决策 11）。
// 只在开发 VM 里、经用户同意后运行，会消耗订阅额度。参数不对时退出码 2 并打印用法；
// 参数对但不在开发 VM（Linux、主机名 moor-dev、非 root）里时也退出，退出码 2。
//   node scripts/sdk-spike.ts --scenario <场景> --record-dir <目录> [--claude <claude 路径>] [--model <模型>]
//
// 场景（录制文件名以场景名开头）：
//   spike            一个会话里两轮对话加一次中断（P0 任务 2.5 的验证）
//   single           单轮纯文本回复
//   two-turn         两轮对话
//   interrupt        回复中途中断
//   bash             调用 Bash 工具的一轮（跳过审批模式）
//   perm-allow       default 模式，让 claude 跑一条 Bash，允许
//   perm-deny        同上，拒绝（message 为 denied by user）
//   perm-interrupt   同上，等到审批请求后中断，观察请求的 signal 是否触发
//   ask-question     default 模式，让 claude 用 AskUserQuestion 问一个两选一的问题，回答第 2 个选项
//   plan-approve     plan 模式，claude 用 ExitPlanMode 请求批准，以 setMode: acceptEdits 批准
//   controls         一轮之后依次 setModel、applyFlagSettings({effortLevel})、setPermissionMode，再发一轮
//   controls-reject  一轮之后 setModel 一个不存在的模型（claude 拒绝），再发一轮
//   background-stop  跳过审批模式，claude 后台跑 sleep 600；先停一个不存在的任务 ID，再停真的那个
//   resume           先后两个进程：resume-1 跑一轮后关闭，resume-2 用 resume 接上再跑一轮
//   auto-default     显式传 permissionMode: 'auto'（中转端不带权限模式时的做法），跑一条 Bash
//   bypass-check     只为确认，不进回放：bypassPermissions 下 AskUserQuestion，以及切到 plan 后
//                    ExitPlanMode，是否仍调用 canUseTool
//
// 用法和中转端一样：query() 的 prompt 传一个消息队列，options 带 includePartialMessages、canUseTool、
// allowDangerouslySkipPermissions: true；新对话用 sessionId 指定 Claude 对话 ID，接上用 resume。
// spawnClaudeCodeProcess 用 test-kit 的录制旁路，录下的原始文件放在 --record-dir，
// 未脱敏，不要放进仓库目录（test:vm 同步时也会清掉 ~/moor-vm/<slug>/work 下的文件）。
// claude 用开发 VM 自己的登录。输出只打印消息类型、回复文本和下面几项观察，不打印初始化响应里的账号信息。
//
// 观察（design.md 决策 11，以 [observe] 开头打印，写进 packages/test-kit/recordings/README.md）：
//   auto-mode          auto-default 的初始化消息报告的 permissionMode，以及这一轮是否成功
//                      （任务 1.3 实测：不传 permissionMode 时 claude 以 default 启动，所以这里显式传 auto）
//   bypass-can-use-tool  bypass-check 里 AskUserQuestion、ExitPlanMode 是否调用了 canUseTool
//   interrupt-signal   perm-interrupt 里中断后，待回答请求的 signal 是否在期限内触发
//   resume-session-id  resume-2 的初始化消息的 session_id 是否等于 resume 的 ID
//   background-tasks   background-stop 里是否出现 system/background_tasks_changed
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, Options, PermissionMode, PermissionResult, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createRecordingSpawn } from '../packages/test-kit/src/recording.ts';

const SCENARIOS = [
  'spike',
  'single',
  'two-turn',
  'interrupt',
  'bash',
  'perm-allow',
  'perm-deny',
  'perm-interrupt',
  'ask-question',
  'plan-approve',
  'controls',
  'controls-reject',
  'background-stop',
  'resume',
  'auto-default',
  'bypass-check',
] as const;
type Scenario = (typeof SCENARIOS)[number];
const INTERRUPT_TIMEOUT_MS = 30_000;
const TURN_TIMEOUT_MS = 180_000;
const CONTROL_TIMEOUT_MS = 30_000;
/** 中断后等待审批请求的 signal 触发的期限。 */
const SIGNAL_WAIT_MS = 15_000;

/** 最小的用户消息队列：push 进去的消息按顺序交给 SDK，end 后迭代结束。 */
class MessageQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private waiting: ((r: IteratorResult<SDKUserMessage>) => void) | undefined;
  private ended = false;

  push(text: string): void {
    const msg: SDKUserMessage = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: msg, done: false });
    } else this.items.push(msg);
  }

  end(): void {
    this.ended = true;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} 超过 ${ms} ms`)), ms))),
  ]);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 一轮的摘要：各类消息的条数、result 的 subtype、回复文本。 */
interface TurnSummary {
  counts: Record<string, number>;
  resultSubtype: string;
  text: string;
  toolUses: string[];
}

function kindOf(msg: SDKMessage): string {
  const sub = (msg as { subtype?: unknown }).subtype;
  return typeof sub === 'string' ? `${msg.type}/${sub}` : msg.type;
}

function observe(name: string, value: unknown): void {
  console.log(`[observe] ${name}=${JSON.stringify(value)}`);
}

/** canUseTool 每次被调用的记录。 */
interface PermissionCall {
  toolName: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}

/** 按场景回答审批请求；返回 undefined 表示交给 Session 的默认处理（允许，原样带回 input）。 */
type Answerer = (call: PermissionCall, session: Session) => Promise<PermissionResult | undefined> | PermissionResult | undefined;

class Session {
  private readonly it: AsyncIterator<SDKMessage>;
  readonly q: Query;
  readonly queue: MessageQueue;
  readonly calls: PermissionCall[] = [];
  /** 读到的每条消息，供场景事后检查。 */
  readonly seen: SDKMessage[] = [];
  answerer: Answerer | undefined;

  constructor(q: Query, queue: MessageQueue) {
    this.q = q;
    this.queue = queue;
    this.it = q[Symbol.asyncIterator]();
  }

  readonly canUseTool: CanUseTool = async (toolName, input, opts) => {
    const call: PermissionCall = { toolName, input, signal: opts.signal };
    this.calls.push(call);
    console.log(`[canUseTool] tool=${toolName}`);
    const answer = await this.answerer?.(call, this);
    return answer ?? { behavior: 'allow', updatedInput: input };
  };

  private async next(what: string): Promise<SDKMessage> {
    const r = await withTimeout(this.it.next(), TURN_TIMEOUT_MS, what);
    if (r.done) throw new Error('会话在预期之前就结束了');
    this.seen.push(r.value);
    return r.value;
  }

  /** 读到这一轮的 result 为止。onMessage 每条消息调用一次，可以在中途发起中断。 */
  async readTurn(onMessage?: (msg: SDKMessage) => void): Promise<TurnSummary> {
    const s: TurnSummary = { counts: {}, resultSubtype: '', text: '', toolUses: [] };
    for (;;) {
      const msg = await this.next('等待 claude 的消息');
      const k = kindOf(msg);
      s.counts[k] = (s.counts[k] ?? 0) + 1;
      if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type === 'text') s.text += block.text;
          if (block.type === 'tool_use') s.toolUses.push(block.name);
        }
      }
      if (msg.type === 'system') {
        const mode = (msg as { permissionMode?: unknown }).permissionMode;
        if (mode !== undefined) console.log(`[system] ${k} permissionMode=${String(mode)}`);
      }
      onMessage?.(msg);
      if (msg.type === 'result') {
        s.resultSubtype = msg.subtype;
        return s;
      }
    }
  }

  /** 一轮结束后继续读，直到出现满足 pred 的消息（例如后台任务的结束通知）。 */
  async readUntil(pred: (msg: SDKMessage) => boolean, what: string): Promise<SDKMessage> {
    for (;;) {
      const msg = await this.next(what);
      console.log(`[after-turn] ${kindOf(msg)}`);
      if (pred(msg)) return msg;
    }
  }

  async turn(prompt: string): Promise<TurnSummary> {
    this.queue.push(prompt);
    return this.readTurn();
  }

  /** 让 claude 写一段长回复，收到第一段流式文本后中断。 */
  async interruptedTurn(): Promise<TurnSummary> {
    this.queue.push('Count from 1 to 300, one number per line, nothing else.');
    let interrupt: Promise<unknown> | undefined;
    const summary = await this.readTurn((msg) => {
      if (interrupt === undefined && msg.type === 'stream_event' && msg.event.type === 'content_block_delta') {
        interrupt = withTimeout(this.q.interrupt(), INTERRUPT_TIMEOUT_MS, '中断');
      }
    });
    if (interrupt === undefined) throw new Error('没有收到流式文本，没能发起中断');
    await interrupt;
    return summary;
  }

  initMessage(): (SDKMessage & { session_id: string; permissionMode?: PermissionMode }) | undefined {
    return this.seen.find((m) => m.type === 'system' && (m as { subtype?: unknown }).subtype === 'init') as
      | (SDKMessage & { session_id: string; permissionMode?: PermissionMode })
      | undefined;
  }

  /**
   * 结束队列，读完剩下的消息，等 SDK 结束。claude 在 stdin 结束后以非 0 退出时，SDK 在这里抛错
   * （带上最后一个错误 result 的文本），这不算本次验证失败，只报告出来，供设计关闭流程时参考。
   */
  async close(): Promise<void> {
    this.queue.end();
    try {
      for (;;) {
        const r = await withTimeout(this.it.next(), TURN_TIMEOUT_MS, '等待会话结束');
        if (r.done) break;
      }
      console.log('[close] SDK 正常结束');
    } catch (err) {
      console.log(`[close] SDK 在关闭时抛错：${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function print(label: string, s: TurnSummary): void {
  console.log(`[${label}] result=${s.resultSubtype} tools=${JSON.stringify(s.toolUses)} counts=${JSON.stringify(s.counts)}`);
  console.log(`[${label}] text=${JSON.stringify(s.text.slice(0, 200))}`);
}

function expectOk(label: string, ok: boolean): void {
  if (!ok) throw new Error(`${label} 的结果不符合预期`);
}

const success = (s: TurnSummary) => s.resultSubtype === 'success';

/** 一个场景要开的 claude 进程。 */
interface ProcessPlan {
  /** 录制文件名前缀。 */
  name: string;
  permissionMode?: PermissionMode;
  /** 接上这个 Claude 对话；不带时用新生成的 sessionId。 */
  resume?: string;
  run: (session: Session, claudeSessionId: string) => Promise<void>;
}

const PERM_PROMPT = 'Use the Bash tool to run exactly this command: mkdir moor-perm-dir && echo moor-perm-ok — then reply with its output only.';

function plansFor(scenario: Scenario, model: string): ProcessPlan[] {
  switch (scenario) {
    case 'spike':
    case 'single':
    case 'two-turn':
    case 'interrupt':
      return [
        {
          name: scenario,
          permissionMode: 'bypassPermissions',
          run: async (session) => {
            if (scenario !== 'interrupt') {
              const t1 = await session.turn('Reply with exactly the word: pong');
              print('turn1', t1);
              expectOk('turn1', success(t1) && /pong/i.test(t1.text));
            }
            if (scenario === 'two-turn' || scenario === 'spike') {
              const t2 = await session.turn('What single word did you reply with last time? Reply with just that word.');
              print('turn2', t2);
              expectOk('turn2', success(t2) && /pong/i.test(t2.text));
            }
            if (scenario === 'interrupt' || scenario === 'spike') {
              const t3 = await session.interruptedTurn();
              print('interrupt', t3);
              // 中断生效的标志是这一轮以 error_during_execution 结束（P0 design.md 决策 8 的实测结论）。
              expectOk('interrupt', t3.resultSubtype === 'error_during_execution' && !/300/.test(t3.text));
              const t4 = await session.turn('Reply with exactly the word: pong');
              print('after-interrupt', t4);
              expectOk('after-interrupt', success(t4) && /pong/i.test(t4.text));
            }
          },
        },
      ];
    case 'bash':
      return [
        {
          name: 'bash',
          permissionMode: 'bypassPermissions',
          run: async (session) => {
            const t = await session.turn('Use the Bash tool to run: echo moor-bash-ok — then reply with its output only.');
            print('bash', t);
            expectOk('bash', success(t) && t.toolUses.includes('Bash') && /moor-bash-ok/.test(t.text));
          },
        },
      ];
    case 'perm-allow':
    case 'perm-deny':
      return [
        {
          name: scenario,
          permissionMode: 'default',
          run: async (session) => {
            session.answerer = (call) =>
              scenario === 'perm-allow' ? undefined : call.toolName === 'Bash' ? { behavior: 'deny', message: 'denied by user' } : undefined;
            const t = await session.turn(PERM_PROMPT);
            print(scenario, t);
            const bashCalls = session.calls.filter((c) => c.toolName === 'Bash').length;
            console.log(`[${scenario}] canUseTool Bash calls=${bashCalls}`);
            expectOk(scenario, success(t) && bashCalls >= 1);
            if (scenario === 'perm-allow') expectOk(scenario, /moor-perm-ok/.test(t.text));
          },
        },
      ];
    case 'perm-interrupt':
      return [
        {
          name: scenario,
          permissionMode: 'default',
          run: async (session) => {
            let signalFired: boolean | undefined;
            session.answerer = async (call) => {
              if (call.toolName !== 'Bash') return undefined;
              // 收到审批请求后中断这一轮，不回答，看 SDK 会不会撤回这个请求（触发 signal）。
              const aborted = new Promise<boolean>((resolve) => {
                if (call.signal.aborted) resolve(true);
                call.signal.addEventListener('abort', () => resolve(true), { once: true });
              });
              await withTimeout(session.q.interrupt(), INTERRUPT_TIMEOUT_MS, '中断');
              signalFired = await Promise.race([aborted, sleep(SIGNAL_WAIT_MS).then(() => false)]);
              return { behavior: 'deny', message: 'interrupted' };
            };
            const t = await session.turn(PERM_PROMPT);
            print(scenario, t);
            observe('interrupt-signal', signalFired ?? 'no-permission-request');
            expectOk(scenario, signalFired !== undefined);
          },
        },
      ];
    case 'ask-question':
      return [
        {
          name: scenario,
          permissionMode: 'default',
          run: async (session) => {
            session.answerer = (call) => {
              if (call.toolName !== 'AskUserQuestion') return undefined;
              return { behavior: 'allow', updatedInput: answerSecondOption(call.input) };
            };
            const t = await session.turn(
              'Use the AskUserQuestion tool to ask me exactly one single-select question, "Which color?", with exactly two options labeled "red" and "blue". After I answer, reply with only the color I chose.',
            );
            print(scenario, t);
            expectOk(scenario, success(t) && session.calls.some((c) => c.toolName === 'AskUserQuestion') && /blue/i.test(t.text));
          },
        },
      ];
    case 'plan-approve':
      return [
        {
          name: scenario,
          permissionMode: 'plan',
          run: async (session) => {
            session.answerer = (call) => {
              if (call.toolName !== 'ExitPlanMode') return undefined;
              return {
                behavior: 'allow',
                updatedInput: call.input,
                updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
              };
            };
            const t = await session.turn(
              'I want a file named hello.txt containing the single word hi. Do not explore the directory. Immediately present a one-step plan with the ExitPlanMode tool; after it is approved, create the file and reply with just: done',
            );
            print(scenario, t);
            const modes = session.seen
              .filter((m) => m.type === 'system')
              .map((m) => (m as { permissionMode?: unknown }).permissionMode)
              .filter((m) => m !== undefined);
            observe('plan-reported-modes', modes);
            expectOk(scenario, success(t) && session.calls.some((c) => c.toolName === 'ExitPlanMode'));
          },
        },
      ];
    case 'controls':
      return [
        {
          name: scenario,
          permissionMode: 'default',
          run: async (session) => {
            const t1 = await session.turn('Reply with exactly the word: pong');
            print('turn1', t1);
            expectOk('turn1', success(t1));
            await withTimeout(session.q.setModel('sonnet'), CONTROL_TIMEOUT_MS, 'setModel');
            console.log('[controls] setModel ok');
            await withTimeout(session.q.applyFlagSettings({ effortLevel: 'low' }), CONTROL_TIMEOUT_MS, 'applyFlagSettings');
            console.log('[controls] applyFlagSettings ok');
            await withTimeout(session.q.setPermissionMode('acceptEdits'), CONTROL_TIMEOUT_MS, 'setPermissionMode');
            console.log('[controls] setPermissionMode ok');
            const t2 = await session.turn('Reply with exactly the word: pong');
            print('turn2', t2);
            expectOk('turn2', success(t2) && /pong/i.test(t2.text));
          },
        },
      ];
    case 'controls-reject':
      return [
        {
          name: scenario,
          permissionMode: 'default',
          run: async (session) => {
            const t1 = await session.turn('Reply with exactly the word: pong');
            print('turn1', t1);
            expectOk('turn1', success(t1));
            let rejected = false;
            try {
              await withTimeout(session.q.setModel('moor-no-such-model'), CONTROL_TIMEOUT_MS, 'setModel（不存在的模型）');
            } catch (err) {
              rejected = !(err instanceof Error && /超过/.test(err.message));
            }
            observe('set-model-rejected', rejected);
            expectOk('controls-reject', rejected);
            const t2 = await session.turn('Reply with exactly the word: pong');
            print('turn2', t2);
            expectOk('turn2', success(t2) && /pong/i.test(t2.text));
          },
        },
      ];
    case 'background-stop':
      return [
        {
          name: scenario,
          permissionMode: 'bypassPermissions',
          run: async (session) => {
            const t = await session.turn(
              'Use the Bash tool with run_in_background set to true to run exactly: sleep 600 — do not wait for it. Then reply with just: started',
            );
            print(scenario, t);
            expectOk(scenario, success(t));
            const changed = session.seen.filter((m) => kindOf(m) === 'system/background_tasks_changed');
            observe('background-tasks', changed.length > 0);
            const taskId = findTaskId(session.seen);
            console.log(`[background-stop] task found=${taskId !== undefined}`);
            if (taskId === undefined) throw new Error('没有找到后台任务的 ID');
            try {
              await withTimeout(session.q.stopTask('moor-no-such-task'), CONTROL_TIMEOUT_MS, 'stopTask（不存在的任务）');
              observe('stop-unknown-task', 'resolved');
            } catch (err) {
              observe('stop-unknown-task', err instanceof Error ? err.message : String(err));
            }
            await withTimeout(session.q.stopTask(taskId), CONTROL_TIMEOUT_MS, 'stopTask');
            console.log('[background-stop] stopTask ok');
            const note = await session.readUntil(
              (m) => kindOf(m) === 'system/task_notification' && (m as { task_id?: unknown }).task_id === taskId,
              '等待后台任务的结束通知',
            );
            observe('stopped-status', (note as { status?: unknown }).status);
            // 停掉以后的集合也录下来（应当为空）。
            await sleep(1000);
          },
        },
      ];
    case 'resume': {
      const shared = { id: '' };
      return [
        {
          name: 'resume-1',
          permissionMode: 'default',
          run: async (session, id) => {
            shared.id = id;
            const t = await session.turn('Remember the word walnut. Reply with exactly the word: ok');
            print('resume-1', t);
            expectOk('resume-1', success(t));
          },
        },
        {
          name: 'resume-2',
          permissionMode: 'default',
          get resume() {
            return shared.id;
          },
          run: async (session, id) => {
            const t = await session.turn('What word did I ask you to remember? Reply with just that word.');
            print('resume-2', t);
            const init = session.initMessage();
            observe('resume-session-id', init?.session_id === id ? 'same' : 'changed');
            expectOk('resume-2', success(t) && /walnut/i.test(t.text));
          },
        },
      ];
    }
    case 'auto-default':
      return [
        {
          name: scenario,
          permissionMode: 'auto',
          run: async (session) => {
            const t = await session.turn('Use the Bash tool to run exactly this command: mkdir moor-auto-dir && echo moor-auto-ok — then reply with its output only.');
            print(scenario, t);
            const init = session.initMessage();
            observe('auto-mode', { reported: init?.permissionMode ?? null, success: success(t), canUseToolCalls: session.calls.map((c) => c.toolName) });
            expectOk(scenario, success(t));
          },
        },
      ];
    case 'bypass-check':
      return [
        {
          name: scenario,
          permissionMode: 'bypassPermissions',
          run: async (session) => {
            session.answerer = (call) => {
              if (call.toolName === 'AskUserQuestion') return { behavior: 'allow', updatedInput: answerSecondOption(call.input) };
              return undefined;
            };
            const t1 = await session.turn(
              'Use the AskUserQuestion tool to ask me exactly one single-select question, "Which color?", with exactly two options labeled "red" and "blue". After I answer, reply with only the color I chose.',
            );
            print('ask', t1);
            const askCalled = session.calls.some((c) => c.toolName === 'AskUserQuestion');
            await withTimeout(session.q.setPermissionMode('plan'), CONTROL_TIMEOUT_MS, 'setPermissionMode(plan)');
            const t2 = await session.turn(
              'I want a file named hello.txt containing the single word hi. Do not explore the directory. Immediately present a one-step plan with the ExitPlanMode tool; after it is approved, create the file and reply with just: done',
            );
            print('plan', t2);
            const planCalled = session.calls.some((c) => c.toolName === 'ExitPlanMode');
            observe('bypass-can-use-tool', { AskUserQuestion: askCalled, ExitPlanMode: planCalled, model });
            expectOk('bypass-check', success(t1) && success(t2));
          },
        },
      ];
  }
}

/** 按 AskUserQuestion 的 input 构造回答：每道题选第 2 个选项。 */
function answerSecondOption(input: Record<string, unknown>): Record<string, unknown> {
  const questions = Array.isArray(input.questions) ? (input.questions as { question?: unknown; options?: { label?: unknown }[] }[]) : [];
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const label = q.options?.[1]?.label ?? q.options?.[0]?.label;
    if (typeof q.question === 'string' && typeof label === 'string') answers[q.question] = label;
  }
  return { ...input, answers };
}

/** 从 task_started 或 background_tasks_changed 里找后台任务的 ID。 */
function findTaskId(seen: SDKMessage[]): string | undefined {
  for (const m of seen) {
    const k = kindOf(m);
    if (k === 'system/task_started') {
      const id = (m as { task_id?: unknown }).task_id;
      if (typeof id === 'string') return id;
    }
    if (k === 'system/background_tasks_changed') {
      const tasks = (m as { tasks?: { task_id?: unknown; ambient?: unknown }[] }).tasks ?? [];
      const t = tasks.find((x) => x.ambient !== true && typeof x.task_id === 'string');
      if (t) return t.task_id as string;
    }
  }
  return undefined;
}

/** 开发 VM 的主机名，见 docs/dev-vm.md。 */
const DEV_VM_HOSTNAME = 'moor-dev';

/**
 * 这个脚本跑真实 claude（有的场景跳过审批），只允许在开发 VM 里、以非 root 用户运行：
 * 在宿主机上跑会用到主代理会话的 Claude 登录（违反 P0 决策 15），并在宿主机上不经审批执行工具。
 */
function checkEnvironment(): string | undefined {
  if (process.platform !== 'linux') return `只能在开发 VM（Linux）里运行，当前平台是 ${process.platform}`;
  if (process.getuid?.() === 0) return '不能以 root 运行（claude 拒绝在 root 下跳过审批）';
  if (os.hostname() !== DEV_VM_HOSTNAME) return `只能在开发 VM（主机名 ${DEV_VM_HOSTNAME}）里运行，当前主机名是 ${os.hostname()}`;
  return undefined;
}

async function runProcess(plan: ProcessPlan, base: { cwd: string; model: string; claudePath: string; recordDir: string }): Promise<void> {
  const claudeSessionId = plan.resume ?? randomUUID();
  const recordSpawn = createRecordingSpawn({
    dir: base.recordDir,
    name: plan.name,
    onFinished: (file) => console.log(`录制文件：${file}`),
  });
  const queue = new MessageQueue();
  let session: Session | undefined;
  const options: Options = {
    cwd: base.cwd,
    model: base.model,
    pathToClaudeCodeExecutable: base.claudePath,
    allowDangerouslySkipPermissions: true,
    includePartialMessages: true,
    spawnClaudeCodeProcess: recordSpawn,
    canUseTool: (toolName, input, opts) => {
      if (!session) throw new Error('会话还没建好');
      return session.canUseTool(toolName, input, opts);
    },
    ...(plan.permissionMode !== undefined ? { permissionMode: plan.permissionMode } : {}),
    ...(plan.resume !== undefined ? { resume: plan.resume } : { sessionId: claudeSessionId }),
  };
  console.log(`[${plan.name}] permissionMode=${plan.permissionMode ?? '(不带)'} ${plan.resume !== undefined ? 'resume' : 'sessionId'}`);
  session = new Session(query({ prompt: queue, options }), queue);
  let finished = false;
  try {
    await plan.run(session, claudeSessionId);
    finished = true;
  } finally {
    // 场景中途失败：结束队列并强制结束 claude 进程，不留在 VM 里
    if (!finished) {
      queue.end();
      session.q.close();
    }
  }
  const init = session.initMessage();
  if (plan.resume === undefined) console.log(`[${plan.name}] init session_id 等于 sessionId：${init?.session_id === claudeSessionId}`);
  await session.close();
}

const USAGE = `用法：node scripts/sdk-spike.ts --scenario <${SCENARIOS.join('|')}> --record-dir <目录> [--claude <路径>] [--model <模型>]`;

function parseCli(): { scenario: Scenario; recordDir: string; claude: string | undefined; model: string } | undefined {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        scenario: { type: 'string' },
        'record-dir': { type: 'string' },
        claude: { type: 'string' },
        model: { type: 'string', default: 'haiku' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    // 不认识的选项、缺值、多余的位置参数：按用法错误处理（不回显参数）
    return undefined;
  }
  const scenario = values.scenario as Scenario | undefined;
  const recordDir = values['record-dir'];
  if (!scenario || !SCENARIOS.includes(scenario) || !recordDir) return undefined;
  return { scenario, recordDir, claude: values.claude, model: values.model };
}

async function main(): Promise<void> {
  const cli = parseCli();
  if (cli === undefined) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const { scenario, recordDir } = cli;
  const values = { claude: cli.claude, model: cli.model };
  const envError = checkEnvironment();
  if (envError !== undefined) {
    console.error(`sdk-spike: ${envError}`);
    process.exitCode = 2;
    return;
  }
  const claudePath = values.claude ?? path.join(os.homedir(), '.npm-global', 'bin', 'claude');

  // 会话的工作目录用临时目录，Bash 场景的命令在这里执行；resume 的两个进程用同一个目录（会话记录按目录存放）。
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'moor-spike-'));
  try {
    for (const plan of plansFor(scenario, values.model)) {
      await runProcess(plan, { cwd, model: values.model, claudePath, recordDir: path.resolve(recordDir) });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(`场景 ${scenario} 完成`);
}

process.exitCode = 1;
setImmediate(() => {
  main().then(
    () => {
      if (process.exitCode === 1) process.exitCode = 0;
    },
    (err: unknown) => {
      console.error(`sdk-spike: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
});
