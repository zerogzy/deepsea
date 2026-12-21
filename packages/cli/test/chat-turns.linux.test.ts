// chat 的 Ctrl+C（main.ts 文件头）：按事件流判断"回复进行中"（统一审查第 1 轮功能-2，客户端）；
// 会话还没开好、订阅还没就绪时按 Ctrl+C 以 0 退出（统一审查第 1 轮功能-3，客户端）。
// Windows 上 SIGINT 直接结束子进程，所以放在 Linux 上测。
import { afterEach, expect, test } from 'vitest';
import { Cleanups, runCli } from './scenarios/cli-client/helpers.ts';
import { attach, fakeAgentEnv, msgs, reply, request } from './fake-agent.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

test('接上一个正在回复的会话（别的连接发起）：Ctrl+C 发中断、不退出；这一轮结束后 Ctrl+C 退出码 0', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 's1', ...args], env, cleanups);
  const push = await attach(agent, 's1', 'running');
  push(msgs.start('m0'));
  push(msgs.delta('partial'));
  await cli.waitStdout((o) => o.includes('partial'), 5000, 'turn output');
  cli.child.kill('SIGINT');
  const intr = await request(agent, 'session.interrupt');
  expect(intr.params).toEqual({ sid: 's1' });
  reply(agent, intr, {});
  push(msgs.assistant('m0', 'partial'));
  push(msgs.stop());
  push(msgs.result());
  await cli.waitStdout((o) => o.includes('[end]'), 5000, 'turn end');
  expect(cli.running).toBe(true);
  cli.child.kill('SIGINT');
  expect((await cli.waitExit(5000)).code).toBe(0);
});

test('session.open 还没有响应时 Ctrl+C：以 0 退出，不是被信号结束', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', ...args], env, cleanups);
  await request(agent, 'session.open');
  cli.child.kill('SIGINT');
  expect(await cli.waitExit(5000)).toEqual({ code: 0, signal: null });
});

test('订阅还没就绪时 Ctrl+C：以 0 退出，不是被信号结束', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', ...args], env, cleanups);
  // P1a 起 session.open 的结果带 claudeSessionId 和 attached（p1a design.md 决策 8）
  reply(agent, await request(agent, 'session.open'), { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false });
  await request(agent, 'session.subscribe');
  cli.child.kill('SIGINT');
  expect(await cli.waitExit(5000)).toEqual({ code: 0, signal: null });
});
