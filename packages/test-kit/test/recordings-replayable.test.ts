// P1c 的录制可以回放（p1c-desktop-client 任务 2.2）：按 recordings/README.md「SDK 依次写入」表里的顺序
// 写入，回放把录制里的输出全部吐完，以 README 写的退出码结束，没有记下错误。
// 这里不经过 SDK，直接写进假进程：顺序表里的每一项只比类型和控制请求的 subtype，和 SDK 写入时一样。
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test } from 'vitest';
import { createReplaySpawn, loadRecording } from '../src/replay.ts';
import type { ReplayProcess } from '../src/replay.ts';

/** 和 README「SDK 依次写入」表一致。 */
const TABLE: { name: string; writes: string[]; exitCode: number }[] = [
  { name: 'midturn', writes: ['initialize', 'user', 'user'], exitCode: 0 },
  { name: 'bg-after', writes: ['initialize', 'user', 'user', 'interrupt'], exitCode: 1 },
  { name: 'thinking', writes: ['initialize', 'user'], exitCode: 0 },
  { name: 'fork-1', writes: ['initialize', 'user', 'user'], exitCode: 0 },
  { name: 'fork-2', writes: ['initialize', 'user'], exitCode: 0 },
  { name: 'stop-tasks', writes: ['initialize', 'user', 'interrupt', 'stop_task', 'stop_task', 'user', 'stop_task'], exitCode: 0 },
];

function lineFor(write: string, i: number): string {
  if (write === 'user') return JSON.stringify({ type: 'user', message: { role: 'user', content: `moor-${i}` }, parent_tool_use_id: null });
  return JSON.stringify({ type: 'control_request', request_id: `moor-req-${i}`, request: { subtype: write } });
}

function spawnOf(name: string): { proc: ReplayProcess; outCount: number } {
  const script = loadRecording(name);
  let proc: ReplayProcess | undefined;
  const spawn = createReplaySpawn(script, { onSpawn: (p) => (proc = p) });
  spawn({ command: 'claude', args: script.args, cwd: process.cwd(), env: {}, signal: new AbortController().signal } as SpawnOptions);
  return { proc: proc!, outCount: script.lines.filter((l) => l.dir === 'out').length };
}

describe.each(TABLE)('$name', ({ name, writes, exitCode }) => {
  test(`按 ${writes.join(' → ')} 写入，吐完全部输出，以 ${exitCode} 退出`, async () => {
    const { proc, outCount } = spawnOf(name);
    const exited = new Promise<number | null>((resolve) => proc.once('exit', (code: number | null) => resolve(code)));
    proc.stdout.resume();
    writes.forEach((w, i) => proc.stdin.write(`${lineFor(w, i)}\n`));
    proc.stdin.end();
    expect(await exited).toBe(exitCode);
    expect(proc.errors).toEqual([]);
    expect(proc.outputs).toHaveLength(outCount);
  });

  test('少写最后一项时吐不完输出（顺序表没有多写）', async () => {
    const { proc, outCount } = spawnOf(name);
    const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
    proc.stdout.resume();
    writes.slice(0, -1).forEach((w, i) => proc.stdin.write(`${lineFor(w, i)}\n`));
    proc.stdin.end();
    await exited;
    expect(proc.outputs.length).toBeLessThan(outCount);
  });
});
