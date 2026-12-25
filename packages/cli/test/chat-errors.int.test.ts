// chat 启动阶段的错误提示（main.ts 文件头"提示和错误每条一行"；统一审查第 1 轮功能-5，客户端）。
import { afterEach, expect, test } from 'vitest';
import { Cleanups, runCli } from './scenarios/cli-client/helpers.ts';
import { fakeAgentEnv, reply, request } from './fake-agent.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

test('--session 指定的会话订阅失败：错误只打印一次，退出码 1', async () => {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', '--session', 'nosuch', ...args], env, cleanups);
  reply(agent, await request(agent, 'session.list'), { sessions: [] });
  const sub = await request(agent, 'session.subscribe');
  agent.send({ ch: 'rpc', id: sub.id, error: { code: 'NO_SUCH_SESSION', message: 'no such session' } });
  expect((await cli.waitExit(10_000)).code).toBe(1);
  expect(cli.stderrLines().filter((l) => l.includes('NO_SUCH_SESSION'))).toEqual(['deepsea: NO_SUCH_SESSION: no such session']);
});
