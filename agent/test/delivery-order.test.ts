// DeliveryOrder 的单元测试（tasks 5.2）：审批请求等它之前放进 SDK 内部队列的消息都被取走后再发布。
// 回放里读循环总能先取完（canUseTool 被调用时队列里通常是空的），排队的分支只能在这里用假的 Query 测。
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { expect, test } from 'vitest';
import { DeliveryOrder } from '../src/sdk/delivery-order.ts';

function fakeQuery() {
  const stream = {
    queue: [] as unknown[],
    enqueue(m: unknown) {
      this.queue.push(m);
    },
    dropNewestQueued(pred: (m: unknown) => boolean) {
      const i = this.queue.findLastIndex(pred);
      if (i !== -1) this.queue.splice(i, 1);
    },
  };
  const take = () => stream.queue.shift();
  return { q: { inputStream: stream } as unknown as Query, stream, take };
}

test('前面还有没取走的消息时，等它们都取走后才执行', () => {
  const { q, stream, take } = fakeQuery();
  const d = new DeliveryOrder(q);
  expect(d.available).toBe(true);
  stream.enqueue('a');
  stream.enqueue('b');
  const ran: string[] = [];
  d.afterQueued(() => ran.push('req1'));
  stream.enqueue('c');
  d.afterQueued(() => ran.push('req2'));
  expect(ran).toEqual([]);
  take();
  d.consumedOne();
  expect(ran).toEqual([]);
  take();
  d.consumedOne();
  expect(ran).toEqual(['req1']);
  take();
  d.consumedOne();
  expect(ran).toEqual(['req1', 'req2']);
});

test('前面的消息都已取走时立即执行', () => {
  const { q, stream, take } = fakeQuery();
  const d = new DeliveryOrder(q);
  stream.enqueue('a');
  take();
  d.consumedOne();
  const ran: string[] = [];
  d.afterQueued(() => ran.push('req'));
  expect(ran).toEqual(['req']);
});

test('SDK 从队列里删掉的消息不算：不会一直等下去', () => {
  const { q, stream, take } = fakeQuery();
  const d = new DeliveryOrder(q);
  stream.enqueue('a');
  stream.enqueue('progress');
  stream.dropNewestQueued((m) => m === 'progress');
  const ran: string[] = [];
  d.afterQueued(() => ran.push('req'));
  take();
  d.consumedOne();
  expect(ran).toEqual(['req']);
});

test('读循环结束时排着的全部执行', () => {
  const { q, stream } = fakeQuery();
  const d = new DeliveryOrder(q);
  stream.enqueue('a');
  const ran: string[] = [];
  d.afterQueued(() => ran.push('req'));
  d.flush();
  expect(ran).toEqual(['req']);
});

test('找不到 SDK 的内部字段时立即执行，并报告不可用', () => {
  const d = new DeliveryOrder({} as unknown as Query);
  expect(d.available).toBe(false);
  const ran: string[] = [];
  d.afterQueued(() => ran.push('req'));
  expect(ran).toEqual(['req']);
});
