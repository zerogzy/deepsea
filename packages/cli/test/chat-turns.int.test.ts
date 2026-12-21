// chat 按事件流判断"回复进行中"（main.ts 文件头；统一审查第 1 轮功能-2，客户端）：
// 别的连接发起的轮次、接上时正在回复的轮次，都要等它结束后才发下一行输入。
import { afterEach, expect, test } from 'vitest';
import { Cleanups, runCli } from './scenarios/cli-client/helpers.ts';
import { attach, fakeAgentEnv, msgs, reply, request } from './fake-agent.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());


test('接上时会话正在回复（session.list 为 running，还没有事件）：输入等这一轮的 result 之后才发出', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);
  const push = await attach(agent, 's1', 'running');
  await cli.sessionId();
  cli.writeLine('next');
  await expect(request(agent, 'session.send', 500)).rejects.toThrow();
  push(msgs.result());
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('next');
  reply(agent, send, {});
});

test('别的连接发起的轮次正在输出：输入等它的 result 之后才发出；自己这一轮结束前不发下一行', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);
  const push = await attach(agent, 's1', 'idle');
  await cli.sessionId();
  // 别的连接的轮次开始输出
  push(msgs.start('m0'));
  push(msgs.delta('other'));
  await cli.waitStdout((o) => o.includes('other'), 5000, 'other turn output');
  cli.writeLine('first');
  cli.writeLine('second');
  await expect(request(agent, 'session.send', 500)).rejects.toThrow();
  push(msgs.assistant('m0', 'other'));
  push(msgs.stop());
  push(msgs.result());
  const first = await request(agent, 'session.send');
  expect(first.params.message.message.content).toBe('first');
  reply(agent, first, {});
  // 自己这一轮还没有 result：second 不发
  await expect(request(agent, 'session.send', 500)).rejects.toThrow();
  push(msgs.start('m1'));
  push(msgs.delta('one'));
  push(msgs.assistant('m1', 'one'));
  push(msgs.stop());
  push(msgs.result());
  const second = await request(agent, 'session.send');
  expect(second.params.message.message.content).toBe('second');
  reply(agent, second, {});
});

test('接上时最后一轮已经结束（历史里以 result 收尾）：输入立即发出', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);
  const push = await attach(agent, 's1', 'idle');
  push(msgs.start('m0'));
  push(msgs.delta('old'));
  push(msgs.assistant('m0', 'old'));
  push(msgs.stop());
  push(msgs.result());
  await cli.waitStdout((o) => o.includes('[end]'), 5000, 'history replayed');
  cli.writeLine('now');
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('now');
});

// 统一审查第 2 轮功能-4：接上时正在回复、这一轮还没有事件，而历史里有之前的轮次。
test('接上时会话正在回复，历史里有已结束的轮次：回放出的旧 result 不结束当前轮次', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);
  const push = await attach(agent, 's1', 'running', 5);
  push(msgs.start('m0'));
  push(msgs.delta('old'));
  push(msgs.assistant('m0', 'old'));
  push(msgs.stop());
  push(msgs.result()); // seq 5：之前那一轮的 result
  await cli.waitStdout((o) => o.includes('[end]'), 5000, 'history replayed');
  cli.writeLine('next');
  await expect(request(agent, 'session.send', 500)).rejects.toThrow();
  push(msgs.result()); // seq 6：当前这一轮结束
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('next');
});
