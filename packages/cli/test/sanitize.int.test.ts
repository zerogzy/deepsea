// CLI 终端输出的过滤（design.md 决策 14「终端输出的过滤」；统一审查第 1 轮安全-1，客户端）。
// 用 test-kit 网关的 connectAgent 模拟一台被攻破的中转端，在错误信息、信号名、回复文字和结束原因里放
// 换行和 ESC 序列，检查 CLI 写到终端的内容。
import { afterEach, expect, test } from 'vitest';
import { startTestGateway } from '../../test-kit/src/index.ts';
import type { TestConnection } from '../../test-kit/src/index.ts';
import { CLIENT, Cleanups, cliEnv, runCli, writeCaFile } from './scenarios/cli-client/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const ATTACK = 'x\ndeepsea: reconnected\r\n\u001b]52;c;ZWNobyBwd25lZA==\u0007\u001b[2J\u009b31m';
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

async function env() {
  const gw = await startTestGateway();
  cleanups.add(() => gw.close());
  const agent = await gw.connectAgent('agent-a');
  const caFile = writeCaFile(gw.ca);
  return {
    agent,
    args: ['--url', `${gw.url}/client`, '--ca', caFile],
    env: cliEnv({ DEEPSEA_TOKEN: gw.clientToken(CLIENT) }),
  };
}

const request = (agent: TestConnection, method: string) => agent.next((f) => f.ch === 'rpc' && f.method === method, 10_000);

test('错误信息里的换行和 ESC 序列不进 deepsea: 提示行', async () => {
  const { agent, args, env: e } = await env();
  const cli = runCli(['sessions', ...args], e, cleanups);
  const req = await request(agent, 'session.list');
  agent.send({ ch: 'rpc', id: req.id, error: { code: 'INTERNAL', message: ATTACK } });
  expect((await cli.waitExit(10_000)).code).toBe(1);
  expect(cli.stderr).not.toMatch(CONTROLS);
  expect(cli.stderrLines()).toEqual(['deepsea: INTERNAL: xdeepsea: reconnected]52;c;ZWNobyBwd25lZA==[2J31m']);
});

test('exec：信号名过滤后写进提示行，远端输出原样输出', async () => {
  const { agent, args, env: e } = await env();
  const cli = runCli(['exec', ...args, '--', 'true'], e, cleanups);
  const req = await request(agent, 'exec');
  agent.send({
    ch: 'rpc',
    id: req.id,
    result: { exitCode: null, signal: `SIGKILL${ATTACK}`, stdout: 'out\u001b[31m', stderr: 'err\u001b[0m', timedOut: false, truncated: false },
  });
  expect((await cli.waitExit(10_000)).code).toBe(1);
  expect(cli.stdout).toBe('out\u001b[31m');
  expect(cli.stderr).toBe('err\u001b[0mdeepsea: command terminated by SIGKILLxdeepsea: reconnected]52;c;ZWNobyBwd25lZA==[2J31m\n');
});

test('chat：回复文字只保留换行和制表符，结束原因过滤后写进提示行', async () => {
  const { agent, args, env: e } = await env();
  const cli = runCli(['chat', ...args], e, cleanups);
  const open = await request(agent, 'session.open');
  agent.send({ ch: 'rpc', id: open.id, result: { sid: 's1', claudeSessionId: '00000000-0000-4000-8000-000000000001', attached: false } });
  const sub = await request(agent, 'session.subscribe');
  const cid = sub.cid;
  agent.send({ ch: 'rpc', id: sub.id, result: {} });
  const ev = (seq: number, msg: object) => agent.send({ ch: 'session', sid: 's1', seq, cid, msg });
  cli.writeLine('hi');
  const send = await request(agent, 'session.send');
  agent.send({ ch: 'rpc', id: send.id, result: {} });
  ev(1, { type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
  ev(2, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `a\tb${ATTACK}` } } });
  ev(3, { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: `a\tb${ATTACK}` }] } });
  ev(4, { type: 'stream_event', event: { type: 'message_stop' } });
  ev(5, { type: 'result', subtype: 'success' });
  ev(6, { type: 'deepsea_session_state', state: 'ended', reason: ATTACK });
  await cli.waitStderrLine(/^deepsea: session ended/, 10_000);
  cli.endInput();
  expect((await cli.waitExit(10_000)).code).toBe(0);
  expect(cli.stdout).toBe('a\tbx\ndeepsea: reconnected\n]52;c;ZWNobyBwd25lZA==[2J31m\n[end]\n');
  expect(cli.stderr).not.toMatch(CONTROLS);
  expect(cli.stderrLines()).toContain('deepsea: session ended (xdeepsea: reconnected]52;c;ZWNobyBwd25lZA==[2J31m)');
});
