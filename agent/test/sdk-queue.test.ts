// 摘用的用户消息队列和控制请求超时（tasks 8.1）。
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, test } from 'vitest';
import { ClaudeControlRequestTimeoutError, isClaudeQueryClosed, QUERY_CLOSED_MESSAGE, runClaudeControl } from '../src/sdk/control.ts';
import { claudeUserMessageWasProvablyUnwritten, createClaudeUserMessageQueue } from '../src/sdk/user-message-queue.ts';

const msg = (text: string): SDKUserMessage => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });

describe('用户消息队列', () => {
  test('push 的消息按顺序交给 SDK，SDK 取下一条时上一条的 push 才 resolve', async () => {
    const q = createClaudeUserMessageQueue();
    const it = q.messages[Symbol.asyncIterator]();
    let firstDone = false;
    const p1 = q.push(msg('a')).then(() => (firstDone = true));
    const p2 = q.push(msg('b'));
    expect((await it.next()).value).toEqual(msg('a'));
    expect(firstDone).toBe(false);
    expect((await it.next()).value).toEqual(msg('b'));
    await p1;
    expect(firstDone).toBe(true);
    q.end();
    expect((await it.next()).done).toBe(true);
    await p2;
  });

  test('队列空时等新消息，不结束', async () => {
    const q = createClaudeUserMessageQueue();
    const it = q.messages[Symbol.asyncIterator]();
    const next = it.next();
    let settled = false;
    void next.then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    void q.push(msg('late'));
    expect((await next).value).toEqual(msg('late'));
  });

  test('fail：还没交出去的消息以"确定没写出"失败，之后的 push 也失败，消息流结束', async () => {
    const q = createClaudeUserMessageQueue();
    const it = q.messages[Symbol.asyncIterator]();
    const p = q.push(msg('a'));
    q.fail(new Error('claude exited'));
    await expect(p).rejects.toSatisfy(claudeUserMessageWasProvablyUnwritten);
    await expect(q.push(msg('b'))).rejects.toSatisfy(claudeUserMessageWasProvablyUnwritten);
    expect((await it.next()).done).toBe(true);
  });

  test('fail：已经交给 SDK、还没确认写出的消息以"结果不明"失败', async () => {
    const q = createClaudeUserMessageQueue();
    const it = q.messages[Symbol.asyncIterator]();
    const p = q.push(msg('a'));
    await it.next();
    q.fail(new Error('claude exited'));
    await expect(p).rejects.toThrow();
    await expect(p).rejects.not.toSatisfy(claudeUserMessageWasProvablyUnwritten);
  });

  test('end：已排队的照常交出，之后结束', async () => {
    const q = createClaudeUserMessageQueue();
    const it = q.messages[Symbol.asyncIterator]();
    void q.push(msg('a'));
    q.end();
    expect((await it.next()).value).toEqual(msg('a'));
    expect((await it.next()).done).toBe(true);
  });
});

describe('控制请求超时', () => {
  test('按时完成时返回结果', async () => {
    expect(await runClaudeControl('interrupt', async () => 'ok', 100)).toBe('ok');
  });

  test('超时抛 ClaudeControlRequestTimeoutError', async () => {
    await expect(runClaudeControl('interrupt', () => new Promise(() => {}), 30)).rejects.toBeInstanceOf(ClaudeControlRequestTimeoutError);
  });

  test('请求本身的错误原样抛出；能识别"查询已关闭"', async () => {
    await expect(runClaudeControl('interrupt', async () => Promise.reject(new Error(QUERY_CLOSED_MESSAGE)), 100)).rejects.toSatisfy(isClaudeQueryClosed);
  });

  test('timeoutMs 为 null 时不设期限', async () => {
    expect(await runClaudeControl('x', () => new Promise((r) => setTimeout(() => r(1), 50)), null)).toBe(1);
  });
});
