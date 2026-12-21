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

  test('事件有缺口：当前消息改用完整文字（已显示的前半段会重复，不缺字）', () => {
    const msgs = [start('m1'), delta('Hel'), assistant('m1', 'Hello'), stop(), result()];
    // 缺口出现在 assistant 之前：前面的 "Hel" 已显示，之后整条再显示一次
    expect(render(msgs, 2)).toBe('HelHello\n[end]\n');
  });

  test('handle 报告一轮结束', () => {
    const r = new ReplyRenderer(() => {});
    expect(r.handle(delta('x')).turnEnded).toBe(false);
    expect(r.handle(result()).turnEnded).toBe(true);
  });

  test('不认识或残缺的消息不抛错', () => {
    expect(() =>
      render([{ type: 'stream_event' }, { type: 'assistant' }, { type: 'assistant', message: { id: 1, content: 'x' } }, { type: 'moor_event_omitted' }]),
    ).not.toThrow();
  });
});
