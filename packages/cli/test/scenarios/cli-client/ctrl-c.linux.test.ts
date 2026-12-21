// 场景测试：cli-client / 中断与退出
// 依据：specs/cli-client/spec.md、specs/agent-session/spec.md（中断当前轮次）；
// 接口 packages/cli/src/main.ts 文件头（回复进行中收到 SIGINT 调 session.interrupt、不退出，这一轮以 result
// 结束后照常输出 "[end]"；没有进行中的轮次时收到 SIGINT 以退出码 0 退出，不关闭会话）。
//
// Linux 专有：要向 CLI 发真实的 SIGINT。Windows 上 child.kill('SIGINT') 直接结束进程，进程收不到信号。
// 由 pnpm test:vm 在开发 VM 里跑。
//
// interrupt 录制：第一轮回复停在流式增量 "1" 之后，直到 SDK 真的发来中断请求，才吐出这一轮剩下的输出和 result；
// 之后再发一条消息，正常回复 "pong"。没有故障注入。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  END_MARK,
  emitted,
  expectNoReplayErrors,
  listSessions,
  received,
  runCli,
  setup,
  sleep,
  turnOutput,
  turnTexts,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const isInterrupt = (m: any): boolean => m.type === 'control_request' && m.request?.subtype === 'interrupt';

describe('cli-client / 中断与退出 / 回复中按 Ctrl+C', () => {
  test('回复正在输出时 SIGINT：发送中断请求，这一轮停止，客户端回到等待输入的状态', async () => {
    const script = loadRecording('interrupt');
    const texts = turnTexts(script);
    expect(texts).toHaveLength(2);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId();
    cli.writeLine('count');

    // 回复正在输出：第一段文字已显示，这一轮停在中断前
    await cli.waitStdout((s) => s.includes(texts[0]!), 5000, 'first reply text');
    const proc = agent.claudes[0]!;
    await sleep(200);
    expect(emitted(proc, (m) => m.type === 'result')).toBe(false);
    expect(cli.stdout).not.toContain(END_MARK);

    cli.child.kill('SIGINT');

    // 发送了中断请求，这一轮停止（以 result 结束）并输出结束标记；客户端没有退出
    await cli.waitStdout((s) => s.includes(END_MARK), 10_000, 'end mark after interrupt');
    expect(received(proc, isInterrupt)).toBe(true);
    expect(cli.stdout).toBe(turnOutput(texts[0]!));
    await sleep(300);
    expect(cli.running).toBe(true);

    // 回到等待输入的状态：再发一条消息，正常得到回复
    cli.writeLine('again');
    await cli.waitStdout((s) => s.split(END_MARK).length - 1 >= 2, 10_000, 'second end mark');
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));

    // 会话一直是同一个，没有结束
    const s = (await listSessions(client)).find((x) => x.sid === sid);
    expect(s?.state).toBe('idle');

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 30_000);
});

describe('cli-client / 中断与退出 / 空闲时按 Ctrl+C', () => {
  test('没有进行中的轮次时 SIGINT：客户端退出，会话留在中转端上，之后可以再接上', async () => {
    const script = loadRecording('single');
    const [text] = turnTexts(script);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId();
    cli.writeLine('ping');
    await cli.waitStdout((s) => s.includes(END_MARK), 5000, 'end mark');
    expect(cli.stdout).toBe(turnOutput(text!));

    // 空闲：这一轮已结束
    cli.child.kill('SIGINT');
    const exit = await cli.waitExit(5000);
    expect(exit).toEqual({ code: 0, signal: null });

    // 没有发中断请求，会话没有关闭
    const proc = agent.claudes[0]!;
    expect(received(proc, isInterrupt)).toBe(false);
    const s = (await listSessions(client)).find((x) => x.sid === sid);
    expect(s).toBeDefined();
    expect(s!.state).toBe('idle');
    expect(proc.exitCode === null && proc.signalCode === null).toBe(true);

    // 之后可以再接上：看到之前的历史
    const again = runCli(['chat', '--session', sid, ...connArgs], env, cleanups);
    expect(await again.sessionId()).toBe(sid);
    await again.waitStdout((out) => out.includes(END_MARK), 5000, 'history after reattach');
    await sleep(200);
    expect(again.stdout).toBe(turnOutput(text!));
    again.endInput();
    expect((await again.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 30_000);

  test('还没发过消息时 SIGINT：客户端退出，退出码 0，新开的会话留在中转端上', async () => {
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: loadRecording('single') });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    const sid = await cli.sessionId();
    await sleep(200);
    cli.child.kill('SIGINT');
    expect(await cli.waitExit(5000)).toEqual({ code: 0, signal: null });

    const s = (await listSessions(client)).find((x) => x.sid === sid);
    expect(s?.state).toBe('idle');
    expectNoReplayErrors(agent);
  }, 20_000);
});
