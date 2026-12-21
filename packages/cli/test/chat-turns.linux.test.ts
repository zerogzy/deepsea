// chat 按事件流判断"回复进行中"时的 Ctrl+C（main.ts 文件头；统一审查第 1 轮功能-2，客户端）。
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
