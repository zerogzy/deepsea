// SDK 验证和录制（design.md 决策 8、15；任务 2.5、2.6）。只在开发 VM 里、经用户同意后运行，会消耗订阅额度。
// 不在开发 VM（Linux、主机名 moor-dev、非 root）里时直接退出，退出码 2。
//   node scripts/sdk-spike.ts --scenario <场景> --record-dir <目录> [--claude <claude 路径>] [--model <模型>]
//
// 场景：
//   spike      一个会话里两轮对话加一次中断（任务 2.5 的验证）
//   single     单轮纯文本回复
//   two-turn   两轮对话
//   interrupt  回复中途中断
//   bash       调用 Bash 工具的一轮（跳过审批模式）
//
// 用法和中转端一样：query() 的 prompt 传一个消息队列，options 带 permissionMode: 'bypassPermissions'
// 和 includePartialMessages；spawnClaudeCodeProcess 用 test-kit 的录制旁路，录下的原始文件放在 --record-dir，
// 未脱敏，不要放进仓库目录（test:vm 同步时也会清掉 ~/moor-vm/work 下的文件）。
// claude 用开发 VM 自己的登录。输出只打印消息类型和回复文本，不打印初始化响应里的账号信息。
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createRecordingSpawn } from '../packages/test-kit/src/recording.ts';

const SCENARIOS = ['spike', 'single', 'two-turn', 'interrupt', 'bash'] as const;
type Scenario = (typeof SCENARIOS)[number];
const INTERRUPT_TIMEOUT_MS = 30_000;
const TURN_TIMEOUT_MS = 180_000;

/** 最小的用户消息队列：push 进去的消息按顺序交给 SDK，end 后迭代结束。正式实现在任务 8.1 摘用 orca 的。 */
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

class Session {
  private readonly it: AsyncIterator<SDKMessage>;
  readonly q: Query;
  readonly queue: MessageQueue;

  constructor(q: Query, queue: MessageQueue) {
    this.q = q;
    this.queue = queue;
    this.it = q[Symbol.asyncIterator]();
  }

  /** 读到这一轮的 result 为止。onMessage 每条消息调用一次，可以在中途发起中断。 */
  async readTurn(onMessage?: (msg: SDKMessage) => void): Promise<TurnSummary> {
    const s: TurnSummary = { counts: {}, resultSubtype: '', text: '', toolUses: [] };
    for (;;) {
      const r = await withTimeout(this.it.next(), TURN_TIMEOUT_MS, '等待 claude 的消息');
      if (r.done) throw new Error('会话在这一轮结束前就结束了');
      const msg = r.value;
      const k = kindOf(msg);
      s.counts[k] = (s.counts[k] ?? 0) + 1;
      if (msg.type === 'assistant') {
        for (const block of msg.message.content) {
          if (block.type === 'text') s.text += block.text;
          if (block.type === 'tool_use') s.toolUses.push(block.name);
        }
      }
      onMessage?.(msg);
      if (msg.type === 'result') {
        s.resultSubtype = msg.subtype;
        return s;
      }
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

function expectOk(label: string, s: TurnSummary, check: (s: TurnSummary) => boolean): void {
  if (!check(s)) throw new Error(`${label} 的结果不符合预期`);
}

async function runScenario(session: Session, scenario: Scenario): Promise<void> {
  const success = (s: TurnSummary) => s.resultSubtype === 'success';
  if (scenario === 'single' || scenario === 'two-turn' || scenario === 'spike') {
    const t1 = await session.turn('Reply with exactly the word: pong');
    print('turn1', t1);
    expectOk('turn1', t1, (s) => success(s) && /pong/i.test(s.text));
  }
  if (scenario === 'two-turn' || scenario === 'spike') {
    const t2 = await session.turn('What single word did you reply with last time? Reply with just that word.');
    print('turn2', t2);
    expectOk('turn2', t2, (s) => success(s) && /pong/i.test(s.text));
  }
  if (scenario === 'interrupt' || scenario === 'spike') {
    const t3 = await session.interruptedTurn();
    print('interrupt', t3);
    // 中断生效的标志是这一轮以 error_during_execution 结束（design.md 决策 8 的实测结论），
    // 模型自己提前停下、以 success 结束不算。
    expectOk('interrupt', t3, (s) => s.resultSubtype === 'error_during_execution' && !/300/.test(s.text));
    // 规格 agent-session「回复进行中中断」：中断后再发一条消息，能正常得到回复。
    const t4 = await session.turn('Reply with exactly the word: pong');
    print('after-interrupt', t4);
    expectOk('after-interrupt', t4, (s) => success(s) && /pong/i.test(s.text));
  }
  if (scenario === 'bash') {
    const t = await session.turn('Use the Bash tool to run: echo moor-bash-ok — then reply with its output only.');
    print('bash', t);
    expectOk('bash', t, (s) => success(s) && s.toolUses.includes('Bash') && /moor-bash-ok/.test(s.text));
  }
}

/** 开发 VM 的主机名，见 docs/dev-vm.md。 */
const DEV_VM_HOSTNAME = 'moor-dev';

/**
 * 这个脚本以跳过审批模式跑真实 claude，只允许在开发 VM 里、以非 root 用户运行：
 * 在宿主机上跑会用到主代理会话的 Claude 登录（违反决策 15），并在宿主机上不经审批执行工具。
 */
function checkEnvironment(): string | undefined {
  if (process.platform !== 'linux') return `只能在开发 VM（Linux）里运行，当前平台是 ${process.platform}`;
  if (process.getuid?.() === 0) return '不能以 root 运行（claude 拒绝在 root 下跳过审批）';
  if (os.hostname() !== DEV_VM_HOSTNAME) return `只能在开发 VM（主机名 ${DEV_VM_HOSTNAME}）里运行，当前主机名是 ${os.hostname()}`;
  return undefined;
}

async function main(): Promise<void> {
  const envError = checkEnvironment();
  if (envError !== undefined) {
    console.error(`sdk-spike: ${envError}`);
    process.exit(2);
  }
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string' },
      'record-dir': { type: 'string' },
      claude: { type: 'string' },
      model: { type: 'string', default: 'haiku' },
    },
    strict: true,
    allowPositionals: false,
  });
  const scenario = values.scenario as Scenario | undefined;
  const recordDir = values['record-dir'];
  if (!scenario || !SCENARIOS.includes(scenario) || !recordDir) {
    console.error(`用法：node scripts/sdk-spike.ts --scenario <${SCENARIOS.join('|')}> --record-dir <目录> [--claude <路径>] [--model <模型>]`);
    process.exit(2);
  }
  const claudePath = values.claude ?? path.join(os.homedir(), '.npm-global', 'bin', 'claude');

  // 会话的工作目录用临时目录，Bash 场景的命令在这里执行。
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'moor-spike-'));
  const recordSpawn = createRecordingSpawn({
    dir: path.resolve(recordDir),
    name: scenario,
    onFinished: (file) => console.log(`录制文件：${file}`),
  });
  const queue = new MessageQueue();
  const q = query({
    prompt: queue,
    options: {
      cwd,
      model: values.model,
      pathToClaudeCodeExecutable: claudePath,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      spawnClaudeCodeProcess: recordSpawn,
    },
  });
  const session = new Session(q, queue);
  try {
    await runScenario(session, scenario);
    await session.close();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  console.log(`场景 ${scenario} 完成`);
}

main().catch((err: unknown) => {
  console.error(`sdk-spike: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
