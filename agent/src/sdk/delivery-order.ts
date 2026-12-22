// 让合成的审批请求排在它之前的 claude 消息后面（规格 session-event-stream「合成的审批请求和 claude 的消息一样编号」）。
//
// SDK 0.3.330 的 Query 从 claude 的标准输出逐行读：普通消息放进内部的 inputStream 排队，等读循环取走；
// 遇到 control_request 就同步调用 canUseTool。所以 canUseTool 被调用的那一刻，它前面的消息可能还排在
// inputStream 里，没有到中转端的读循环。直接发布请求，它的序号就会比前面的消息小。
//
// 做法：数 SDK 往 inputStream 放了多少条（包住 enqueue，被 dropNewestQueued 删掉的减回去），读循环数
// 取到了多少条。canUseTool 被调用时记下当时放进去的条数，读循环取到这么多条以后再发布请求。
// 这依赖 SDK 的内部字段；找不到这些字段时退回立即发布，并由 available 告诉调用方记一条警告。
// 场景测试 control-request-numbering 守着这一点：升级 SDK 后内部变了，它会失败。
import type { Query } from '@anthropic-ai/claude-agent-sdk';

interface InternalStream {
  enqueue: (m: unknown) => void;
  dropNewestQueued?: (pred: (m: unknown) => boolean) => void;
  queue?: unknown[];
}

export class DeliveryOrder {
  /** 找到了 SDK 的内部字段。 */
  readonly available: boolean;
  private enqueued = 0;
  private consumed = 0;
  private waiting: { target: number; run: () => void }[] = [];

  constructor(q: Query) {
    const stream = (q as unknown as { inputStream?: InternalStream }).inputStream;
    if (stream === undefined || typeof stream.enqueue !== 'function' || !Array.isArray(stream.queue)) {
      this.available = false;
      return;
    }
    this.available = true;
    const enqueue = stream.enqueue.bind(stream);
    stream.enqueue = (m) => {
      this.enqueued++;
      enqueue(m);
    };
    const drop = stream.dropNewestQueued?.bind(stream);
    if (drop !== undefined) {
      stream.dropNewestQueued = (pred) => {
        const before = stream.queue!.length;
        drop(pred);
        this.enqueued -= before - stream.queue!.length;
      };
    }
  }

  /** 读循环每取到一条消息、处理完以后调用。 */
  consumedOne(): void {
    this.consumed++;
    this.release(false);
  }

  /** 等现在已经放进去的消息都被读循环取走后执行 run；已经取完就立即执行。 */
  afterQueued(run: () => void): void {
    const target = this.enqueued;
    if (!this.available || this.consumed >= target) {
      run();
      return;
    }
    this.waiting.push({ target, run });
  }

  /** 读循环结束：排着的全部执行。 */
  flush(): void {
    this.release(true);
  }

  private release(all: boolean): void {
    while (this.waiting.length > 0 && (all || this.consumed >= this.waiting[0]!.target)) {
      this.waiting.shift()!.run();
    }
  }
}
