// chat 的待回答请求和其他输入交错时的行为（p1a design.md 决策 10，main.ts 文件头；统一审查第 1 轮功能-C1、C2、C4、C5；第 3 轮安全3-1）。
// 用假中转端精确控制事件和 RPC 回应的先后。
import { afterEach, expect, test } from 'vitest';
import { fakeAgentEnv, msgs, reply, request } from './fake-agent.ts';
import { Cleanups, runCli, sleep } from './scenarios/cli-client/helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const CSID = '00000000-0000-4000-8000-000000000001';
const ALLOW = 'deepsea: allow Bash? [y/n]';
/** 审批提示打印了几次（每次开头和末尾各一行，design.md 决策 10）。 */
const prompts = (cli: { countStderr(line: string): number }): number => cli.countStderr(ALLOW) / 2;
const EARLIER = /^deepsea: \d+ earlier line\(s\) will be handled after this request, not as its answer$/;
const bash = (id: string, command = 'ls') => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command }, tool_use_id: `tu-${id}` },
});
const settled = (id: string) => ({ type: 'deepsea_request_settled', request_id: id, outcome: 'answered' });

/** 开一个新会话、订阅就绪，发出第一条消息、这一轮开始。 */
async function started() {
  const { agent, args, env } = await fakeAgentEnv(cleanups);
  const cli = runCli(['chat', ...args], env, cleanups);
  reply(agent, await request(agent, 'session.open'), { sid: 's1', claudeSessionId: CSID, attached: false });
  const sub = await request(agent, 'session.subscribe');
  reply(agent, sub, {});
  let seq = 0;
  const ev = (msg: object) => agent.send({ ch: 'session', sid: 's1', seq: ++seq, cid: sub.cid, msg });
  await cli.waitStderrLine(/^deepsea: session s1 /, 10_000);
  cli.writeLine('hi');
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('hi');
  reply(agent, send, {});
  ev(msgs.start('m1'));
  return { agent, cli, ev };
}

const noRequest = (agent: Parameters<typeof request>[0], method: string, ms = 500) =>
  request(agent, method, ms).then(
    () => true,
    () => false,
  );

test('功能-C1：控制指令进行中到达的请求，在指令返回后打印，且只打印一次', async () => {
  const { agent, cli, ev } = await started();
  cli.writeLine(':model sonnet');
  const sm = await request(agent, 'session.setModel');
  ev(bash('r1'));
  await sleep(300);
  // 前提：指令还没返回时不打印
  expect(prompts(cli)).toBe(0);
  reply(agent, sm, {});
  await cli.waitStderrLine(ALLOW, 5000);
  const lines = cli.stderrLines();
  expect(lines.indexOf('deepsea: ok')).toBeLessThan(lines.indexOf(ALLOW));
  cli.writeLine('y');
  const ans = await request(agent, 'session.answer');
  expect(ans.params).toMatchObject({ requestId: 'r1', response: { behavior: 'allow' } });
  reply(agent, ans, {});
  ev(settled('r1'));
  await sleep(300);
  expect(prompts(cli)).toBe(1);
  expect(cli.stderr).not.toContain('settled elsewhere');
  // 提示之前没有排队的行，不打印说明
  expect(cli.stderrLines().some((l) => EARLIER.test(l))).toBe(false);
});

test('功能-C2：回答没送到：提示失败，请求放回队首重新打印，下一行再答一次', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1'));
  await cli.waitStderrLine(ALLOW, 5000);
  cli.writeLine('n');
  const a1 = await request(agent, 'session.answer');
  agent.send({ ch: 'rpc', id: a1.id, error: { code: 'INTERNAL', message: 'boom' } });
  await cli.waitStderrLine(/^deepsea: answer failed: INTERNAL/, 5000);
  await cli.waitStderrCount(ALLOW, 4, 5000);
  cli.writeLine('y');
  const a2 = await request(agent, 'session.answer');
  expect(a2.params).toMatchObject({ requestId: 'r1', response: { behavior: 'allow' } });
  reply(agent, a2, {});
  ev(settled('r1'));
  await sleep(300);
  expect(cli.stderr).not.toContain('settled elsewhere');
});

test('功能-C2：回答返回 NO_SUCH_REQUEST：提示在别处结束（只一次），之后的行作为普通消息', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1'));
  await cli.waitStderrLine(ALLOW, 5000);
  cli.writeLine('y');
  const a1 = await request(agent, 'session.answer');
  // 别处的回答先到：settled 在回答的错误响应之前
  ev(settled('r1'));
  agent.send({ ch: 'rpc', id: a1.id, error: { code: 'NO_SUCH_REQUEST', message: 'no such request' } });
  await cli.waitStderrLine('deepsea: request r1 settled elsewhere', 5000);
  ev(msgs.result());
  await cli.waitEndMarks(1, 5000);
  cli.writeLine('next');
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('next');
  await sleep(200);
  expect(cli.countStderr('deepsea: request r1 settled elsewhere')).toBe(1);
  expect(prompts(cli)).toBe(1);
});

test('功能-C4、安全-1：提示打印之前输入的行不算回答，这一轮结束后作为普通消息发出', async () => {
  const { agent, cli, ev } = await started();
  cli.writeLine('y');
  await sleep(300);
  // 前提：这一行输入时还没有请求
  expect(prompts(cli)).toBe(0);
  ev(bash('r1'));
  await cli.waitStderrLine(ALLOW, 5000);
  // 告诉用户先输入的那行之后才处理、不作为回答，说明在提示之前，最后一行仍是真提示（安全2-1、2-3）
  const lines = cli.stderrLines();
  expect(lines.filter((l) => EARLIER.test(l))).toEqual(['deepsea: 1 earlier line(s) will be handled after this request, not as its answer']);
  expect(lines.findIndex((l) => EARLIER.test(l))).toBeLessThan(lines.indexOf(ALLOW));
  await cli.waitFor(() => cli.stderrLines().at(-1) === ALLOW && prompts(cli) === 1, 5000, 'trailing prompt line');
  expect(await noRequest(agent, 'session.answer')).toBe(false);
  cli.writeLine('n');
  const ans = await request(agent, 'session.answer');
  expect(ans.params).toMatchObject({ requestId: 'r1', response: { behavior: 'deny', message: 'denied by user' } });
  reply(agent, ans, {});
  ev(settled('r1'));
  ev(msgs.result());
  const send = await request(agent, 'session.send');
  expect(send.params.message.message.content).toBe('y');
});

test('功能-C5：几个请求按顺序逐个打印和回答；队中的请求在别处结束后不再打印', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1', 'one'));
  ev(bash('r2', 'two'));
  ev(bash('r3', 'three'));
  await cli.waitStderrLine(ALLOW, 5000);
  await sleep(200);
  // 只打印队首
  expect(prompts(cli)).toBe(1);
  expect(cli.stderr).toContain('"command": "one"');
  expect(cli.stderr).not.toContain('"command": "two"');
  ev(settled('r2'));
  await cli.waitStderrLine('deepsea: request r2 settled elsewhere', 5000);
  cli.writeLine('y');
  const a1 = await request(agent, 'session.answer');
  expect(a1.params.requestId).toBe('r1');
  reply(agent, a1, {});
  ev(settled('r1'));
  await cli.waitStderrCount(ALLOW, 4, 5000);
  expect(cli.stderr).toContain('"command": "three"');
  expect(cli.stderr).not.toContain('"command": "two"');
  cli.writeLine('n');
  const a3 = await request(agent, 'session.answer');
  expect(a3.params.requestId).toBe('r3');
});

test('功能-C5：队首请求在别处结束：提示后打印下一个', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1', 'one'));
  ev(bash('r2', 'two'));
  await cli.waitStderrLine(ALLOW, 5000);
  ev(settled('r1'));
  await cli.waitStderrLine('deepsea: request r1 settled elsewhere', 5000);
  await cli.waitStderrCount(ALLOW, 4, 5000);
  cli.writeLine('y');
  const a = await request(agent, 'session.answer');
  expect(a.params.requestId).toBe('r2');
});

test('功能-C5：有待回答的请求时标准输入结束：以 0 退出，不关闭会话', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1'));
  await cli.waitStderrLine(ALLOW, 5000);
  cli.endInput();
  expect((await cli.waitExit(5000)).code).toBe(0);
  expect(await noRequest(agent, 'session.close', 200)).toBe(false);
  expect(await noRequest(agent, 'session.answer', 200)).toBe(false);
});

const ask2 = (id: string) => ({
  type: 'control_request',
  request_id: id,
  request: {
    subtype: 'can_use_tool',
    tool_name: 'AskUserQuestion',
    input: {
      questions: [
        { question: 'Q1?', multiSelect: false, options: [{ label: 'a1' }, { label: 'b1' }] },
        { question: 'Q2?', multiSelect: false, options: [{ label: 'a2' }, { label: 'b2' }] },
      ],
    },
    tool_use_id: `tu-${id}`,
  },
});

test('功能-C2-1：两道题的提问答完后回答没送到：从第 1 题重新问起，重答的内容是新输入的', async () => {
  const { agent, cli, ev } = await started();
  ev(ask2('q1'));
  await cli.waitStderrLine('deepsea: Q1?', 5000);
  cli.writeLine('1');
  await cli.waitStderrLine('deepsea: Q2?', 5000);
  cli.writeLine('1');
  const a1 = await request(agent, 'session.answer');
  expect(a1.params.response.updatedInput.answers).toEqual({ 'Q1?': 'a1', 'Q2?': 'a2' });
  agent.send({ ch: 'rpc', id: a1.id, error: { code: 'INTERNAL', message: 'boom' } });
  await cli.waitStderrCount('deepsea: Q1?', 2, 5000);
  cli.writeLine('2');
  await cli.waitStderrCount('deepsea: Q2?', 2, 5000);
  cli.writeLine('2');
  const a2 = await request(agent, 'session.answer');
  expect(a2.params.response.updatedInput.answers).toEqual({ 'Q1?': 'b1', 'Q2?': 'b2' });
});

test('功能-C2-1：回答没送到、放回队首后又在别处结束：提示 settled elsewhere，打印队中的下一个', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1', 'one'));
  ev(bash('r2', 'two'));
  await cli.waitStderrLine(ALLOW, 5000);
  cli.writeLine('y');
  const a1 = await request(agent, 'session.answer');
  agent.send({ ch: 'rpc', id: a1.id, error: { code: 'INTERNAL', message: 'boom' } });
  await cli.waitStderrCount(ALLOW, 4, 5000);
  ev(settled('r1'));
  await cli.waitStderrLine('deepsea: request r1 settled elsewhere', 5000);
  await cli.waitStderrCount(ALLOW, 6, 5000);
  expect(cli.stderr).toContain('"command": "two"');
  cli.writeLine('n');
  const a2 = await request(agent, 'session.answer');
  expect(a2.params.requestId).toBe('r2');
});

test('功能-C2-1、C2-3：回答在途时请求先在别处结束，回答随后失败：提示 settled elsewhere，不再打印提示', async () => {
  const { agent, cli, ev } = await started();
  ev(bash('r1'));
  await cli.waitStderrLine(ALLOW, 5000);
  cli.writeLine('y');
  const a1 = await request(agent, 'session.answer');
  ev(settled('r1'));
  await sleep(200);
  agent.send({ ch: 'rpc', id: a1.id, error: { code: 'INTERNAL', message: 'boom' } });
  await cli.waitStderrLine('deepsea: request r1 settled elsewhere', 5000);
  await sleep(300);
  expect(prompts(cli)).toBe(1);
  expect(cli.countStderr('deepsea: request r1 settled elsewhere')).toBe(1);
  ev(msgs.result());
  await cli.waitEndMarks(1, 5000);
  cli.writeLine('next');
  expect((await request(agent, 'session.send')).params.message.message.content).toBe('next');
});

test('安全3-1：提示等回答时输入结束：客户端退出之前写出存着的回复文字', async () => {
  const { cli, ev } = await started();
  ev(bash('r1'));
  await cli.waitStderrCount(ALLOW, 2, 5000);
  ev(msgs.delta('held-text\n'));
  await sleep(300);
  // 前提：提示等回答时回复文字没有写出
  expect(cli.stdout).not.toContain('held-text');
  cli.endInput();
  expect(await cli.waitExit(5000)).toEqual({ code: 0, signal: null });
  expect(cli.stdout).toContain('held-text\n');
});
