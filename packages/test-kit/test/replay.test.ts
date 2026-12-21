// 模拟 claude 回放（tasks 7.1）：用 2.6 的录制驱动真实的 SDK query()。
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test } from 'vitest';
import { MAX_FRAME_BYTES } from '../../protocol/src/index.ts';
import { createReplaySpawn, loadFaultScript, loadRecording, parseRecording, withFaults } from '../src/replay.ts';
import type { ReplayProcess, ReplayScript } from '../src/replay.ts';

/** 和中转端一样的用法：prompt 是一个可以随时推消息的队列。 */
class Queue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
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
    this.waiting?.({ value: undefined, done: true });
    this.waiting = undefined;
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => (this.waiting = r));
      },
    };
  }
}

function start(script: ReplayScript) {
  const procs: ReplayProcess[] = [];
  const queue = new Queue();
  const q = query({
    prompt: queue,
    options: {
      // 不会真的启动：spawnClaudeCodeProcess 返回假进程。路径给一个存在的文件，免得 SDK 启动前检查失败
      pathToClaudeCodeExecutable: process.execPath,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      spawnClaudeCodeProcess: createReplaySpawn(script, { onSpawn: (p) => procs.push(p) }),
    },
  });
  const it = q[Symbol.asyncIterator]();
  /** 读到这一轮的 result。 */
  const turn = async (onMessage?: (m: SDKMessage) => void): Promise<SDKMessage[]> => {
    const msgs: SDKMessage[] = [];
    for (;;) {
      const r = await it.next();
      if (r.done) throw new Error(`stream ended early; errors: ${procs.flatMap((p) => p.errors).join('; ')}`);
      msgs.push(r.value);
      onMessage?.(r.value);
      if (r.value.type === 'result') return msgs;
    }
  };
  return { q, it, queue, procs, turn };
}

function text(msgs: SDKMessage[]): string {
  return msgs
    .filter((m) => m.type === 'assistant')
    .flatMap((m) => (m as any).message.content)
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('');
}

describe('用录制驱动真实的 SDK', () => {
  test('单轮：拿到流式增量、完整回复和成功的 result，关闭后进程以录制的退出码退出', async () => {
    const s = start(loadRecording('single'));
    s.queue.push('anything');
    const msgs = await s.turn();
    expect(msgs.some((m) => m.type === 'stream_event')).toBe(true);
    expect(text(msgs)).toBe('pong');
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    s.queue.end();
    expect(await s.it.next()).toMatchObject({ done: true });
    expect(s.procs).toHaveLength(1);
    expect(s.procs[0]!.errors).toEqual([]);
    expect(s.procs[0]!.exitCode).toBe(0);
  });

  test('两轮对话：第二轮在第二条消息发出后才回放', async () => {
    const s = start(loadRecording('two-turn'));
    s.queue.push('first');
    const t1 = await s.turn();
    expect(t1.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    // 第二条消息还没发：回放停在这里，不会自己吐出第二轮
    await new Promise((r) => setTimeout(r, 100));
    const before = s.procs[0]!.inputs.length;
    s.queue.push('second');
    const t2 = await s.turn();
    expect(s.procs[0]!.inputs.length).toBe(before + 1);
    expect(t2.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    expect(text(t2).length).toBeGreaterThan(0);
    s.queue.end();
    expect(await s.it.next()).toMatchObject({ done: true });
    expect(s.procs[0]!.errors).toEqual([]);
  });

  test('中断：回复停在中断之前，SDK 发 interrupt 后收到 error_during_execution，之后还能再回复一轮', async () => {
    const s = start(loadRecording('interrupt'));
    s.queue.push('long');
    let interrupted: Promise<unknown> | undefined;
    const t1 = await s.turn((m) => {
      if (interrupted === undefined && m.type === 'stream_event' && (m as any).event.type === 'content_block_delta') {
        interrupted = s.q.interrupt();
      }
    });
    await interrupted;
    expect(t1.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution' });
    s.queue.push('again');
    const t2 = await s.turn();
    expect(t2.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    s.queue.end();
    await s.it.next();
    expect(s.procs[0]!.errors).toEqual([]);
  });

  test('调用 Bash 工具的一轮照常回放', async () => {
    const s = start(loadRecording('bash'));
    s.queue.push('run something');
    const msgs = await s.turn();
    const toolUses = msgs.filter((m) => m.type === 'assistant').flatMap((m: any) => m.message.content).filter((b: any) => b.type === 'tool_use');
    expect(toolUses.map((b: any) => b.name)).toContain('Bash');
    expect(msgs.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
    s.queue.end();
    await s.it.next();
  });

  test('control_response 里的 request_id 换成 SDK 实际发来的', async () => {
    const s = start(loadRecording('single'));
    s.queue.push('x');
    await s.turn();
    const init = JSON.parse(s.procs[0]!.inputs[0]!);
    expect(init.type).toBe('control_request');
    const recorded = JSON.parse(loadRecording('single').lines.find((l) => l.dir === 'in')!.line).request_id;
    expect(init.request_id).not.toBe(recorded);
    const resp = s.procs[0]!.outputs.map((o) => JSON.parse(o)).find((o) => o.type === 'control_response');
    expect(resp.response.request_id).toBe(init.request_id);
    s.queue.end();
    await s.it.next();
  });
});

describe('输入对不上时明确失败', () => {
  test('脚本里没有的第二条消息：记进 errors，进程以 1 退出', async () => {
    const s = start(loadRecording('single'));
    s.queue.push('x');
    await s.turn();
    s.queue.push('extra');
    await expect(s.turn()).rejects.toThrow();
    expect(s.procs[0]!.errors.join('\n')).toMatch(/unexpected input/);
    expect(s.procs[0]!.exitCode).toBe(1);
  });
});

describe('故障注入', () => {
  const single = () => loadRecording('single');
  const outLine = (script: ReplayScript, pred: (o: any) => boolean) =>
    script.lines.find((l) => l.dir === 'out' && pred(JSON.parse(l.line)))!.fileLine;

  test('在回复中途退出：SDK 拿不到 result，进程退出码是注入的值', async () => {
    const base = single();
    const at = outLine(base, (o) => o.type === 'assistant');
    const s = start(withFaults(base, [{ kind: 'exit', beforeLine: at, code: 137 }]));
    s.queue.push('x');
    await expect(s.turn()).rejects.toThrow();
    expect(s.procs[0]!.exitCode).toBe(137);
  });

  test('在某行之前延迟', async () => {
    const base = single();
    const at = outLine(base, (o) => o.type === 'result');
    const s = start(withFaults(base, [{ kind: 'delay', beforeLine: at, ms: 300 }]));
    s.queue.push('x');
    const t0 = Date.now();
    await s.turn();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290);
    s.queue.end();
    await s.it.next();
  });

  test('把一条消息换成编码后超过帧上限的', async () => {
    const base = single();
    const at = outLine(base, (o) => o.type === 'assistant');
    const s = start(withFaults(base, [{ kind: 'replace', line: at, with: 'too_large' }]));
    s.queue.push('x');
    const msgs = await s.turn();
    const big = msgs.find((m) => m.type === 'assistant')!;
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(MAX_FRAME_BYTES);
    s.queue.end();
    await s.it.next();
  });

  test('把一条消息换成嵌套超过协议深度的', async () => {
    const base = single();
    const at = outLine(base, (o) => o.type === 'assistant');
    const s = start(withFaults(base, [{ kind: 'replace', line: at, with: 'too_deep' }]));
    s.queue.push('x');
    const msgs = await s.turn();
    const deep = msgs.find((m) => m.type === 'assistant') as any;
    let d = 0;
    for (let v = deep.moor_test_nested; v !== undefined; v = v.n) d++;
    expect(d).toBeGreaterThan(64);
    s.queue.end();
    await s.it.next();
  });

  test('故障只能指向 out 行；故障脚本必须写明依据', () => {
    const base = single();
    const inLine = base.lines.find((l) => l.dir === 'in')!.fileLine;
    expect(() => withFaults(base, [{ kind: 'delay', beforeLine: inLine, ms: 1 }])).toThrow();
    expect(() => loadFaultScript('../x')).toThrow();
  });
});

describe('parseRecording', () => {
  test('没有 exit 记录、有不认识的记录时报错', () => {
    expect(() => parseRecording('{"kind":"meta","format":1,"args":[]}\n', 'x')).toThrow(/no exit/);
    expect(() => parseRecording('{"weird":1}\n{"kind":"exit","code":0,"signal":null}\n', 'x')).toThrow(/unrecognized/);
  });

  test('kill 立即以该信号退出，exit 事件带信号', async () => {
    const proc = createReplaySpawn(loadRecording('single'))({ command: 'x', args: [], env: {}, signal: new AbortController().signal } as any) as ReplayProcess;
    const exited = new Promise<unknown[]>((r) => proc.once('exit', (...a: unknown[]) => r(a)));
    expect(proc.kill('SIGKILL')).toBe(true);
    expect(await exited).toEqual([null, 'SIGKILL']);
    expect(proc.killed).toBe(true);
    expect(proc.signalCode).toBe('SIGKILL');
    expect(proc.kill('SIGKILL')).toBe(false);
  });
});

describe('recordings/faults 下的故障脚本', () => {
  test.each(['crash-mid-reply', 'too-large-message', 'too-deep-message'])('%s 能加载，故障指向 assistant 消息', (name) => {
    const s = loadFaultScript(name);
    expect(s.faults.length).toBeGreaterThan(0);
    for (const f of s.faults) {
      const at = f.kind === 'replace' ? f.line : f.beforeLine;
      expect(JSON.parse(s.lines.find((l) => l.fileLine === at)!.line).type).toBe('assistant');
    }
  });
});
