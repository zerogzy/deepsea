// P1c 的两个故障脚本（p1c-desktop-client 任务 2.4、design.md 决策 14「故障脚本」）：能加载，
// 回放时分别出现 stop_task 的拒绝回应和 status 为 rejected 的 rate_limit_event。
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test } from 'vitest';
import { createReplaySpawn, loadFaultScript, loadRecording, withFaults } from '../src/replay.ts';
import type { ReplayProcess, ReplayScript } from '../src/replay.ts';

function run(script: ReplayScript, writes: string[]): Promise<ReplayProcess> {
  let proc: ReplayProcess | undefined;
  createReplaySpawn(script, { onSpawn: (p) => (proc = p) })({
    command: 'claude',
    args: script.args,
    cwd: process.cwd(),
    env: {},
    signal: new AbortController().signal,
  } as SpawnOptions);
  const p = proc!;
  const exited = new Promise<ReplayProcess>((resolve) => p.once('exit', () => resolve(p)));
  p.stdout.resume();
  writes.forEach((w, i) => {
    const line =
      w === 'user'
        ? { type: 'user', message: { role: 'user', content: 'x' }, parent_tool_use_id: null }
        : { type: 'control_request', request_id: `deepsea-req-${i}`, request: { subtype: w } };
    p.stdin.write(`${JSON.stringify(line)}\n`);
  });
  p.stdin.end();
  return exited;
}

const parsed = (p: ReplayProcess) => p.outputs.map((o) => JSON.parse(o) as Record<string, any>);

describe('stop-task-rejected', () => {
  test('第一个 stop_task 回拒绝，第二个、第三个照录制回成功', async () => {
    const p = await run(loadFaultScript('stop-task-rejected'), ['initialize', 'user', 'interrupt', 'stop_task', 'stop_task', 'user', 'stop_task']);
    expect(p.errors).toEqual([]);
    const responses = parsed(p).filter((m) => m.type === 'control_response' && ['deepsea-req-3', 'deepsea-req-4', 'deepsea-req-6'].includes(m.response.request_id));
    expect(responses.map((m) => [m.response.request_id, m.response.subtype])).toEqual([
      ['deepsea-req-3', 'error'],
      ['deepsea-req-4', 'success'],
      ['deepsea-req-6', 'success'],
    ]);
    expect(responses[0]!.response).toEqual({ subtype: 'error', request_id: 'deepsea-req-3', error: 'Task btza68k3r could not be stopped', error_code: 'rejected' });
  });
});

describe('quota-rejected', () => {
  test('rate_limit_event 的状态是 rejected、带 resetsAt，其余字段和录制相同', async () => {
    const p = await run(loadFaultScript('quota-rejected'), ['initialize', 'user']);
    expect(p.errors).toEqual([]);
    const events = parsed(p).filter((m) => m.type === 'rate_limit_event');
    expect(events).toHaveLength(1);
    expect(events[0]!.rate_limit_info.status).toBe('rejected');
    expect(events[0]!.rate_limit_info.resetsAt).toBe(1797800000);
    const original = JSON.parse(loadRecording('single').lines.find((l) => l.fileLine === 13)!.line) as Record<string, any>;
    expect({ ...events[0]!.rate_limit_info, status: 'x', resetsAt: 0 }).toEqual({ ...original.rate_limit_info, status: 'x', resetsAt: 0 });
    // 之后的回复照录制回放
    expect(parsed(p).some((m) => m.type === 'result' && m.subtype === 'success')).toBe(true);
  });

  test('rate_limit_rejected 只能指向 rate_limit_event，并且 resetsAt 是整数', () => {
    const single = loadRecording('single');
    const assistant = single.lines.find((l) => l.dir === 'out' && l.line.includes('"type":"assistant"'))!.fileLine;
    expect(() => withFaults(single, [{ kind: 'replace', line: assistant, with: 'rate_limit_rejected', resetsAt: 1 }])).toThrow(/not a rate_limit_event/);
    expect(() => withFaults(single, [{ kind: 'replace', line: 13, with: 'rate_limit_rejected', resetsAt: 1.5 }])).toThrow(/integer resetsAt/);
  });
});
