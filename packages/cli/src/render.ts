// chat 的回复显示（design.md 决策 14）：以 text_delta 增量为准，按消息 ID 记下已经显示过的增量文字；
// 完整的 assistant 消息到来时，只显示它的文字里还没显示过的部分：增量没显示过（补发从消息中间开始、
// 拿不到开头）就显示整段；缺口丢了后半段增量，就从已显示的地方接着补上。
// SDK 每个内容块单独发一条 assistant（同一个消息 ID），紧跟在这个块的增量后面。所以带文字的 assistant
// 处理完就清空这个 ID 已显示的增量，下一个文字块从头记（统一审查第 2 轮功能-3）；不带文字的（工具调用）不动它。
// 这样历史回放、断线补发和缺口都不会重复或缺字。
// 写出之前去掉 \n、\t 以外的控制字符（design.md 决策 14「终端输出的过滤」）；去重按原文比较。

import { cleanText } from './sanitize.ts';

type Msg = Record<string, any>;

export interface RenderResult {
  /** 这条事件是一轮的 result。 */
  turnEnded: boolean;
}

export class ReplyRenderer {
  private readonly write: (text: string) => void;
  /** 每条消息已经显示过的增量文字。 */
  private readonly shown = new Map<string, string>();
  /** 当前正在流式输出、而且看到了开头（message_start）的消息 ID。 */
  private current: string | undefined;
  private atLineStart = true;

  constructor(write: (text: string) => void) {
    this.write = write;
  }

  private out(raw: string): void {
    const text = cleanText(raw);
    if (text.length === 0) return;
    this.write(text);
    this.atLineStart = text.endsWith('\n');
  }

  handle(msg: Msg): RenderResult {
    if (msg['type'] === 'stream_event') {
      const ev = msg['event'] as Msg | undefined;
      if (ev?.['type'] === 'message_start') {
        const id = ev['message']?.['id'];
        this.current = typeof id === 'string' ? id : undefined;
      } else if (ev?.['type'] === 'content_block_delta' && ev['delta']?.['type'] === 'text_delta') {
        const text = ev['delta']['text'];
        if (this.current !== undefined && typeof text === 'string') {
          this.shown.set(this.current, (this.shown.get(this.current) ?? '') + text);
          this.out(text);
        }
      } else if (ev?.['type'] === 'message_stop') {
        this.current = undefined;
      }
      return { turnEnded: false };
    }
    if (msg['type'] === 'assistant') {
      const id = msg['message']?.['id'];
      const content = msg['message']?.['content'];
      let text = '';
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      }
      if (text.length === 0) return { turnEnded: false };
      const printed = typeof id === 'string' ? (this.shown.get(id) ?? '') : '';
      // 增量是完整文字的前缀时补上没显示的部分；对不上就不再显示
      if (text.startsWith(printed)) this.out(text.slice(printed.length));
      if (typeof id === 'string') this.shown.delete(id);
      return { turnEnded: false };
    }
    if (msg['type'] === 'result') {
      if (!this.atLineStart) this.out('\n');
      this.out('[end]\n');
      return { turnEnded: true };
    }
    return { turnEnded: false };
  }

  /**
   * 事件有缺口（STREAM_GAP）：当前消息的后半段增量可能丢了，之后的增量不再接着显示，
   * 等它的完整消息到来时从已显示的地方补齐。
   */
  gap(): void {
    this.current = undefined;
  }
}
