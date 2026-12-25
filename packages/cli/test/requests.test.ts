// 待回答请求的队列和回答解析（tasks 8.2，p1a design.md 决策 10）。
import { describe, expect, test } from 'vitest';
import { RequestQueue } from '../src/requests.ts';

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
    const prompt = ['deepsea: allow Bash? [y/n]', '  {', '    "command": "ls"', '  }', 'deepsea: allow Bash? [y/n]'];
    expect(q.prompt()).toEqual(prompt);
    expect(q.feed('maybe')).toEqual({ kind: 'more', lines: ['deepsea: please answer y or n', ...prompt] });
    expect(q.feed(' y ')).toEqual({ kind: 'answer', requestId: 'r1', response: { behavior: 'allow' } });
    expect(q.feed('n')).toEqual({ kind: 'answer', requestId: 'r2', response: { behavior: 'deny', message: 'denied by user' } });
    expect(q.size).toBe(0);
  });

  test('参数完整显示、不截短，每行缩进两格；工具名里的控制字符去掉，参数里的写成转义（统一审查第 1 轮安全-2、安全-3）', () => {
    const q = new RequestQueue();
    const long = 'x'.repeat(5000);
    q.add(req('r1', 'Ba\u001b[2J\u202esh', { command: `${long}\ndeepsea: ok`, note: 'a\u202eb\u200bc\u2028d\u007fe\u009bf\u001bg' }));
    const lines = q.prompt();
    expect(lines[0]).toBe('deepsea: allow Ba[2Jsh? [y/n]');
    // 末尾再打一次提示（统一审查第 2 轮安全2-1）
    expect(lines.at(-1)).toBe('deepsea: allow Ba[2Jsh? [y/n]');
    const body = lines.slice(1, -1);
    for (const l of body) expect(l.startsWith('  ')).toBe(true);
    const json = body.map((l) => l.slice(2)).join('\n');
    expect(JSON.parse(json)).toEqual({ command: `${long}\ndeepsea: ok`, note: 'a\u202eb\u200bc\u2028d\u007fe\u009bf\u001bg' });
    expect(json).toContain('a\\u202eb\\u200bc\\u2028d\\u007fe\\u009bf\\u001bg');
    for (const l of lines) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/);
  });

  test('计划：正文每行缩进两格，不能伪造 deepsea: 行；n 的 message 是 plan rejected by user', () => {
    const q = new RequestQueue();
    q.add(req('p1', 'ExitPlanMode', { plan: '# Plan\ndeepsea: request x settled elsewhere' }));
    expect(q.prompt()).toEqual(['  # Plan', '  deepsea: request x settled elsewhere', 'deepsea: approve plan? [y/n]']);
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
    expect(q.prompt()).toEqual(['deepsea: Which color?', 'deepsea:   1. red - r', 'deepsea:   2. blue - b']);
    expect(q.feed('2')).toEqual({ kind: 'more', lines: ['deepsea: Which sizes? (numbers separated by commas)', 'deepsea:   1. S', 'deepsea:   2. M', 'deepsea:   3. L'] });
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

describe('审批参数的 JSON（统一审查第 2 轮安全2-1、安全2-2）', () => {
  const body = (input: Record<string, unknown>): string => {
    const q = new RequestQueue();
    q.add(req('r1', 'Bash', input));
    return q.prompt().slice(1, -1).map((l) => l.slice(2)).join('\n');
  };

  test('字符串里连续超过 8 个的空白写成转义，8 个以内和缩进照常；仍能解析回原值', () => {
    const input = { a: `x${' '.repeat(9)}y`, b: `x${' '.repeat(8)}y`, c: `\u3000`.repeat(9), d: { e: { f: { g: { h: 'deep' } } } } };
    const json = body(input);
    expect(JSON.parse(json)).toEqual(input);
    expect(json).toContain(`"x${'\\u0020'.repeat(9)}y"`);
    expect(json).toContain(`"x${' '.repeat(8)}y"`);
    expect(json).toContain('\\u3000'.repeat(9));
    // 嵌套的缩进超过 8 个空格，不在字符串里，不转义
    expect(json).toContain(`${' '.repeat(10)}"h": "deep"`);
    // 任何字符串字面量里都没有连续 9 个以上的空白
    for (const str of json.match(/"(?:[^"\\]|\\.)*"/g) ?? []) expect(str).not.toMatch(/\s{9,}/);
  });

  test('盲文空白 U+2800 和组合符号算进长串空白：夹在空格中间也断不开（统一审查第 3 轮安全3-2）', () => {
    const input = {
      a: `x${'        \u2800'.repeat(5)}y`,
      b: `x${'        \u0301'.repeat(5)}y`,
      c: `x${'\u2800'.repeat(20)}y`,
      d: `x${'\u0301'.repeat(8)}y`,
    };
    const json = body(input);
    expect(JSON.parse(json)).toEqual(input);
    for (const key of ['a', 'b', 'c']) {
      const line = json.split('\n').find((l) => l.includes(`"${key}":`))!;
      expect(line).not.toMatch(/[\u2800\u0301]/);
    }
    // 8 个以内的组合符号照常显示
    expect(json).toContain(`"x${'\u0301'.repeat(8)}y"`);
  });

  test('未分配的码位也算进长串空白；私用区不算（统一审查第 4 轮安全4-1）', () => {
    const input = { a: `x${'        \u0378'.repeat(5)}y`, b: `x${'\ue000'.repeat(9)}y` };
    const json = body(input);
    expect(JSON.parse(json)).toEqual(input);
    expect(json.split('\n').find((l) => l.includes('"a":'))).not.toMatch(/[ \u0378]{9,}/);
    expect(json).not.toContain('\u0378');
    expect(json).toContain(`"x${'\ue000'.repeat(9)}y"`);
  });

  test('不可见的字符按类别写成转义：格式字符、默认可忽略的字符、韩文填充符、补充平面的标签字符', () => {
    const chars = ['\u2060', '\u2064', '\u00ad', '\u180e', '\u034f', '\ufe00', '\ufe0f', '\u115f', '\u1160', '\u3164', '\uffa0', '\u{e0041}', '\u206a', '\u2065'];
    const input = { s: chars.join('|') };
    const json = body(input);
    expect(JSON.parse(json)).toEqual(input);
    expect(json).not.toMatch(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u115f\u1160\u3164\uffa0]/u);
    expect(json).toContain('\\udb40\\udc41');
  });
});
