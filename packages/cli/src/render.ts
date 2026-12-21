// chat 的回复显示（design.md 决策 14）：以 text_delta 增量为准，按消息 ID 记下已经显示过增量的消息；
// 完整的 assistant 消息到来时，这条消息的增量没显示过（补发从消息中间开始、拿不到开头）才显示它的文字。
// 这样历史回放和断线补发都不会重复显示。

type Msg = Record<string, any>;

export interface RenderResult {
  /** 这条事件是一轮的 result。 */
  turnEnded: boolean;
}

export class ReplyRenderer {
  private readonly write: (text: string) => void;
  /** 显示过增量的消息 ID。 */
  private readonly deltaShown = new Set<string>();
  /** 当前正在流式输出、而且看到了开头（message_start）的消息 ID。 */
  private current: string | undefined;
  private atLineStart = true;

  constructor(write: (text: string) => void) {
    this.write = write;
  }

  private out(text: string): void {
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
          this.deltaShown.add(this.current);
          this.out(text);
        }
      } else if (ev?.['type'] === 'message_stop') {
        this.current = undefined;
      }
      return { turnEnded: false };
    }
    if (msg['type'] === 'assistant') {
      const id = msg['message']?.['id'];
      if (typeof id === 'string' && this.deltaShown.has(id)) return { turnEnded: false };
      const content = msg['message']?.['content'];
      if (Array.isArray(content)) {
        for (const block of content) if (block?.type === 'text' && typeof block.text === 'string') this.out(block.text);
      }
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
   * 事件有缺口（STREAM_GAP）：当前消息的后半段增量可能丢了，改为等它的完整消息再显示
   * （已显示的前半段会重复，但不会缺字）。
   */
  gap(): void {
    if (this.current !== undefined) this.deltaShown.delete(this.current);
    this.current = undefined;
  }
}
