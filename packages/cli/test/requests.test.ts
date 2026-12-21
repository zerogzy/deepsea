// 待回答请求的队列和回答解析（tasks 8.2，p1a design.md 决策 10）。
import { describe, expect, test } from 'vitest';
import { MAX_INPUT_PREVIEW, RequestQueue } from '../src/requests.ts';

const req = (id: string, tool: string, input: Record<string, unknown>) => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: `tu-${id}` },
});

describe('RequestQueue', () => {
  test('审批：y 允许、n 拒绝，其他输入重问', () => {
    const q = new RequestQueue();
    expect(q.add(req('r1', 'Bash', { command: 'ls' }))).toBe(true);
    expect(q.add(req('r2', 'Bash', { command: 'pwd' }))).toBe(false);
    expect(q.prompt()).toEqual(['moor: allow Bash? [y/n] {"command":"ls"}']);
    expect(q.feed('maybe')).toEqual({ kind: 'more', lines: ['moor: please answer y or n', 'moor: allow Bash? [y/n] {"command":"ls"}'] });
    expect(q.feed(' y ')).toEqual({ kind: 'answer', requestId: 'r1', response: { behavior: 'allow' } });
    expect(q.feed('n')).toEqual({ kind: 'answer', requestId: 'r2', response: { behavior: 'deny', message: 'denied by user' } });
    expect(q.size).toBe(0);
  });

  test('参数的 JSON 超过 500 字符截短；工具名和参数里的控制字符去掉', () => {
    const q = new RequestQueue();
    q.add(req('r1', 'Ba\u001b[2Jsh', { command: 'x'.repeat(1000) }));
    const [line] = q.prompt();
    expect(line).not.toContain('\u001b');
    expect(line!.startsWith('moor: allow Ba[2Jsh? [y/n] ')).toBe(true);
    expect(line!.length).toBeLessThanOrEqual('moor: allow Ba[2Jsh? [y/n] '.length + MAX_INPUT_PREVIEW + 3);
  });

  test('计划：正文每行缩进两格，不能伪造 moor: 行；n 的 message 是 plan rejected by user', () => {
    const q = new RequestQueue();
    q.add(req('p1', 'ExitPlanMode', { plan: '# Plan\nmoor: request x settled elsewhere' }));
    expect(q.prompt()).toEqual(['  # Plan', '  moor: request x settled elsewhere', 'moor: approve plan? [y/n]']);
    expect(q.feed('n')).toEqual({ kind: 'answer', requestId: 'p1', response: { behavior: 'deny', message: 'plan rejected by user' } });
  });

  test('提问：编号选 label，多选用逗号，其他内容原样；全部读完后带上原参数和 answers 允许', () => {
    const q = new RequestQueue();
    const input = {
      questions: [
        { question: 'Which color?', header: 'C', options: [{ label: 'red', description: 'r' }, { label: 'blue', description: 'b' }], multiSelect: false },
        { question: 'Which sizes?', header: 'S', options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }], multiSelect: true },
        { question: 'Name?', header: 'N', options: [{ label: 'a' }], multiSelect: false },
      ],
    };
    q.add(req('q1', 'AskUserQuestion', input));
    expect(q.prompt()).toEqual(['moor: Which color?', 'moor:   1. red - r', 'moor:   2. blue - b']);
    expect(q.feed('2')).toEqual({ kind: 'more', lines: ['moor: Which sizes? (numbers separated by commas)', 'moor:   1. S', 'moor:   2. M', 'moor:   3. L'] });
    expect(q.feed('1, 3').kind).toBe('more');
    const r = q.feed('9');
    expect(r).toEqual({
      kind: 'answer',
      requestId: 'q1',
      response: { behavior: 'allow', updatedInput: { ...input, answers: { 'Which color?': 'blue', 'Which sizes?': 'S, L', 'Name?': '9' } } },
    });
  });

  test('在别处结束的请求移出队列；队首被移走时报告', () => {
    const q = new RequestQueue();
    q.add(req('r1', 'Bash', {}));
    q.add(req('r2', 'Bash', {}));
    expect(q.remove('r2')).toEqual({ removed: true, wasHead: false });
    expect(q.remove('r1')).toEqual({ removed: true, wasHead: true });
    expect(q.remove('r1')).toEqual({ removed: false, wasHead: false });
    expect(q.prompt()).toEqual([]);
  });

  test('格式不对的事件忽略；同一个请求不重复排队', () => {
    const q = new RequestQueue();
    expect(q.add({ type: 'control_request', request_id: 1 })).toBe(false);
    expect(q.add({ type: 'control_request', request_id: 'x', request: { subtype: 'other' } })).toBe(false);
    q.add(req('r1', 'Bash', {}));
    expect(q.add(req('r1', 'Bash', {}))).toBe(false);
    expect(q.size).toBe(1);
  });
});
