// chat 的回复显示和去重（design.md 决策 14）。
import { describe, expect, test } from 'vitest';
import { ReplyRenderer } from '../src/render.ts';

const start = (id: string) => ({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
const delta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const stop = () => ({ type: 'stream_event', event: { type: 'message_stop' } });
const assistant = (id: string, text: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });
const result = () => ({ type: 'result', subtype: 'success' });

function render(msgs: object[], gapAt?: number): string {
  let out = '';
  const r = new ReplyRenderer((t) => (out += t));
  msgs.forEach((m, i) => {
    if (i === gapAt) r.gap();
    r.handle(m as Record<string, unknown>);
  });
  return out;
}

const fullTurn = [start('m1'), delta('Hel'), delta('lo'), assistant('m1', 'Hello'), stop(), result()];

describe('ReplyRenderer', () => {
  test('完整的一轮：增量边到边显示，完整消息不重复，结尾 [end]', () => {
    expect(render(fullTurn)).toBe('Hello\n[end]\n');
  });

  test('从消息中间开始（看不到 message_start）：不显示半截增量，改用完整消息的文字', () => {
    expect(render(fullTurn.slice(2))).toBe('Hello\n[end]\n');
  });

  test('从任意位置开始回放都不重复、不缺字（只要从这条消息的开头或之后开始）', () => {
    for (let from = 0; from <= 3; from++) {
      expect(render(fullTurn.slice(from))).toBe('Hello\n[end]\n');
    }
  });

  test('result 前已经换行时不再多加空行', () => {
    expect(render([start('m1'), delta('Hi\n'), assistant('m1', 'Hi\n'), result()])).toBe('Hi\n[end]\n');
  });

  test('一轮里多条消息（中间有工具调用）：各自按增量显示；工具调用不显示', () => {
    const msgs = [
      start('m1'),
      delta('Running.'),
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
      assistant('m1', 'Running.'),
      stop(),
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
      start('m2'),
      delta('Done'),
      assistant('m2', 'Done'),
      stop(),
      result(),
    ];
    expect(render(msgs)).toBe('Running.Done\n[end]\n');
  });

  test('事件有缺口：从已显示的地方用完整文字补齐，不重复、不缺字', () => {
    const msgs = [start('m1'), delta('Hel'), assistant('m1', 'Hello'), stop(), result()];
    // 缺口出现在 assistant 之前：前面的 "Hel" 已显示，只补 "lo"
    // （测试修正：第一版把重复显示 "HelHello" 写成了期望，违反决策 14 的"不会重复显示"）
    expect(render(msgs, 2)).toBe('Hello\n[end]\n');
  });

  test('缺口之后同一条消息又来了增量：不接着显示（可能缺了中间一段），由完整消息补齐', () => {
    const msgs = [start('m1'), delta('Hel'), delta('lo, wor'), delta('ld'), assistant('m1', 'Hello, world'), stop(), result()];
    expect(render(msgs, 2)).toBe('Hello, world\n[end]\n');
  });

  test('多段增量从任意一段开始回放、或在任意位置出现缺口，文字都正好显示一次', () => {
    const msgs = [start('m1'), delta('a'), delta('bc'), delta('def'), assistant('m1', 'abcdef'), stop(), result()];
    // 起点不晚于完整消息（从它之后开始就没有这条消息的文字可显示了）
    for (let from = 0; from <= 4; from++) {
      expect(render(msgs.slice(from))).toBe('abcdef\n[end]\n');
      for (let gapAt = 1; gapAt < msgs.length - from; gapAt++) expect(render(msgs.slice(from), gapAt)).toBe('abcdef\n[end]\n');
    }
  });

  // SDK 每个内容块单独发一条 assistant（同一个消息 ID），紧跟在这个块的增量后面（统一审查第 2 轮功能-3）
  test('一条消息两个文字块：缺口在第二块中间时，从已显示的地方补齐，不缺字', () => {
    const msgs = [start('m1'), delta('First. '), assistant('m1', 'First. '), delta('Sec'), assistant('m1', 'Second.'), stop(), result()];
    expect(render(msgs)).toBe('First. Second.\n[end]\n');
    expect(render(msgs, 4)).toBe('First. Second.\n[end]\n');
  });

  test('一条消息两个文字块：从任意位置开始回放、在任意位置出现缺口，文字都正好显示一次', () => {
    const msgs = [
      start('m1'),
      delta('ab'),
      delta('c'),
      assistant('m1', 'abc'),
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } },
      delta('de'),
      delta('f'),
      assistant('m1', 'def'),
      stop(),
      result(),
    ];
    for (let from = 0; from <= 3; from++) {
      expect(render(msgs.slice(from))).toBe('abcdef\n[end]\n');
      for (let gapAt = 1; gapAt < msgs.length - from; gapAt++) expect(render(msgs.slice(from), gapAt), `from ${from} gap ${gapAt}`).toBe('abcdef\n[end]\n');
    }
  });

  test('handle 报告一轮结束', () => {
    const r = new ReplyRenderer(() => {});
    expect(r.handle(delta('x')).turnEnded).toBe(false);
    expect(r.handle(result()).turnEnded).toBe(true);
  });

  test('不认识或残缺的消息不抛错', () => {
    expect(() =>
      render([{ type: 'stream_event' }, { type: 'assistant' }, { type: 'assistant', message: { id: 1, content: 'x' } }, { type: 'deepsea_event_omitted' }]),
    ).not.toThrow();
  });
});

describe('ReplyRenderer 终端输出的过滤（design.md 决策 14；统一审查第 1 轮安全-1，客户端）', () => {
  const ESC_TEXT = 'a\u001b]52;c;cHdu\u0007b\r\n\tc\u009b2J';
  test('增量和完整消息都去掉 \\n、\\t 以外的控制字符', () => {
    expect(render([start('m1'), delta(ESC_TEXT), assistant('m1', ESC_TEXT), stop(), result()])).toBe('a]52;c;cHdub\n\tc2J\n[end]\n');
    expect(render([assistant('m1', ESC_TEXT), result()])).toBe('a]52;c;cHdub\n\tc2J\n[end]\n');
  });

  test('去重按原文比较：增量里有控制字符时，完整消息也不重复显示', () => {
    expect(render([start('m1'), delta('x\u001b['), delta('1m'), assistant('m1', 'x\u001b[1my'), stop(), result()])).toBe('x[1my\n[end]\n');
  });

  test('一段增量只有控制字符时不输出，也不影响结束标记前的换行判断', () => {
    expect(render([start('m1'), delta('hi'), delta('\u001b'), assistant('m1', 'hi\u001b'), stop(), result()])).toBe('hi\n[end]\n');
  });
});
