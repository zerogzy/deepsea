// 等回答时先不显示的回复文字（p1a design.md 决策 10「等回答时的输出」）：claude 的回复文字顶格输出，被注入的 claude
// 可以在审批提示之后输出一段格式一样的假提示。所以提示打印之后到请求了结之前，回复文字先存在这里，了结后一次写出，
// 写在下一个提示之前。存着的超过上限（按 UTF-16 码元计）时只留开头和末尾各一半，写出时在两段中间提示省略了多少。

/** 存着的回复文字的上限：256 KiB 个 UTF-16 码元。 */
export const HOLD_LIMIT = 256 * 1024;

export class HeldOutput {
  private readonly write: (text: string) => void;
  private readonly omittedNote: (count: number) => void;
  private readonly limit: number;
  private holding = false;
  private head = '';
  private tail = '';
  private omitted = 0;

  /**
   * @param write 写出回复文字
   * @param omittedNote 超过上限时，在开头和末尾两段之间提示省略了多少个码元
   */
  constructor(write: (text: string) => void, omittedNote: (count: number) => void, limit = HOLD_LIMIT) {
    this.write = write;
    this.omittedNote = omittedNote;
    this.limit = limit;
  }

  /** 回复文字：存着时先存，否则直接写出。 */
  out(text: string): void {
    if (!this.holding) {
      this.write(text);
      return;
    }
    if (this.omitted === 0 && this.head.length + text.length <= this.limit) {
      this.head += text;
      return;
    }
    const half = Math.floor(this.limit / 2);
    let rest: string;
    if (this.omitted === 0) {
      // 第一次超过上限：开头留一半，其余的按末尾处理
      const all = this.head + text;
      this.head = all.slice(0, half);
      rest = all.slice(half);
    } else {
      rest = this.tail + text;
    }
    this.tail = rest.slice(-half);
    this.omitted += rest.length - this.tail.length;
  }

  /** 开始存（打印了等回答的提示）。 */
  hold(): void {
    this.holding = true;
  }

  /** 不再存（请求了结），把存着的一次写出。 */
  release(): void {
    this.holding = false;
    const { head, tail, omitted } = this;
    this.head = '';
    this.tail = '';
    this.omitted = 0;
    if (head.length > 0) this.write(head);
    if (omitted > 0) this.omittedNote(omitted);
    if (tail.length > 0) this.write(tail);
  }
}
