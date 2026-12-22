// 中转端共用流控对象的单元测试（p1b-files-and-streams 任务 8.3，design.md 决策 10）。
import { describe, expect, test } from 'vitest';
import { backlogOnlyFlow, createFlowControl } from '../src/flow-control.ts';

describe('createFlowControl', () => {
  test('backlog 原样取自给定的函数', () => {
    let n = 5;
    const flow = createFlowControl(() => n);
    expect(flow.backlog()).toBe(5);
    n = 7;
    expect(flow.backlog()).toBe(7);
  });

  test('暂停按 cid 记，互不影响', () => {
    const flow = createFlowControl(() => 0);
    expect(flow.isPaused('c1')).toBe(false);
    flow.setPaused('c1', true);
    expect(flow.isPaused('c1')).toBe(true);
    expect(flow.isPaused('c2')).toBe(false);
    flow.setPaused('c1', false);
    expect(flow.isPaused('c1')).toBe(false);
  });

  test('恢复时通知这个 cid 的监听一次，之后自动注销；暂停不通知；其他 cid 的监听不受影响', () => {
    const flow = createFlowControl(() => 0);
    const calls: string[] = [];
    flow.setPaused('c1', true);
    flow.setPaused('c2', true);
    flow.onResume('c1', () => calls.push('a'));
    flow.onResume('c1', () => calls.push('b'));
    flow.onResume('c2', () => calls.push('c2'));
    flow.setPaused('c1', true);
    expect(calls).toEqual([]);
    flow.setPaused('c1', false);
    expect(calls).toEqual(['a', 'b']);
    flow.setPaused('c1', true);
    flow.setPaused('c1', false);
    expect(calls).toEqual(['a', 'b']);
    flow.setPaused('c2', false);
    expect(calls).toEqual(['a', 'b', 'c2']);
  });

  test('同一个函数注册两次，恢复时调两次；取消其中一个只少一次', () => {
    const flow = createFlowControl(() => 0);
    let n = 0;
    const l = () => n++;
    flow.setPaused('c1', true);
    const off = flow.onResume('c1', l);
    flow.onResume('c1', l);
    off();
    off();
    flow.setPaused('c1', false);
    expect(n).toBe(1);
  });

  test('监听里再注册的，等下一次恢复才通知', () => {
    const flow = createFlowControl(() => 0);
    const calls: number[] = [];
    flow.setPaused('c1', true);
    flow.onResume('c1', () => {
      calls.push(1);
      flow.setPaused('c1', true);
      flow.onResume('c1', () => calls.push(2));
    });
    flow.setPaused('c1', false);
    expect(calls).toEqual([1]);
    expect(flow.isPaused('c1')).toBe(true);
    flow.setPaused('c1', false);
    expect(calls).toEqual([1, 2]);
  });

  test('forget：清除这个 cid 的暂停和监听，不通知；其他 cid 不受影响', () => {
    const flow = createFlowControl(() => 0);
    const calls: string[] = [];
    flow.setPaused('c1', true);
    flow.setPaused('c2', true);
    flow.onResume('c1', () => calls.push('c1'));
    flow.onResume('c2', () => calls.push('c2'));
    flow.forget('c1');
    expect(flow.isPaused('c1')).toBe(false);
    expect(flow.isPaused('c2')).toBe(true);
    flow.setPaused('c1', true);
    flow.setPaused('c1', false);
    expect(calls).toEqual([]);
    flow.setPaused('c2', false);
    expect(calls).toEqual(['c2']);
  });

  test('forgetAll：清除全部暂停和监听，不通知', () => {
    const flow = createFlowControl(() => 0);
    const calls: string[] = [];
    flow.setPaused('c1', true);
    flow.setPaused('c2', true);
    flow.onResume('c1', () => calls.push('c1'));
    flow.onResume('c2', () => calls.push('c2'));
    flow.forgetAll();
    expect(flow.isPaused('c1')).toBe(false);
    expect(flow.isPaused('c2')).toBe(false);
    flow.setPaused('c1', true);
    flow.setPaused('c1', false);
    flow.setPaused('c2', true);
    flow.setPaused('c2', false);
    expect(calls).toEqual([]);
  });
});

describe('backlogOnlyFlow', () => {
  test('从不暂停，积压取自给定的函数，onResume 返回可调用的取消函数', () => {
    const flow = backlogOnlyFlow(() => 3);
    expect(flow.isPaused('c1')).toBe(false);
    expect(flow.backlog()).toBe(3);
    const off = flow.onResume('c1', () => {
      throw new Error('should not be called');
    });
    expect(() => off()).not.toThrow();
  });
});
