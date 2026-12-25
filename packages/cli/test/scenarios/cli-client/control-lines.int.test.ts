// 场景测试：cli-client / 控制指令行
// 依据：openspec/changes/p1a-session-interaction/specs/cli-client/spec.md（ADDED「控制指令行」）；
// p1a design.md 决策 7（session.setModel → set_model、session.setEffort → apply_flag_settings 的 effortLevel、
// session.setPermissionMode → set_permission_mode；claude 拒绝时回 CONTROL_FAILED）、决策 10（":model <模型>"、
// ":effort <级别>"、":mode <模式>"、":stop <任务 ID>"；成功打印 "deepsea: ok"，失败打印 "deepsea: <错误码>"，不退出；
// "::" 开头的行去掉一个冒号后当作普通消息发送）、决策 11（inputMessages 记下 SDK 写入的每一行）。
// 接口 packages/cli/src/main.ts 文件头（提示写标准错误）。
//
// 录制和写入顺序（recordings/README.md）：
// - controls：initialize → user → set_model('sonnet') → apply_flag_settings({effortLevel:'low'})
//   → set_permission_mode('acceptEdits') → user。控制请求要在第一轮之后、按这个顺序发出，所以「切换模型」先跑一轮，
//   再依次输入 ":model sonnet"、":effort low"、":mode acceptEdits"，最后再发一轮。控制行如果被当成消息发出去，
//   回放会在 set_model 的位置收到 user 而报错。
// - controls-reject：initialize → user → set_model（claude 以 error 回应）→ user。录制里的模型名是
//   旧产品名开头的 …-no-such-model（录制保持改名前的写法），回放不比控制请求的内容，测试按规格输入 ":model no-such-model"，并断言交给 claude 的就是它。
// 每条控制行都等上一条的结果（或上一轮的结束标记）出现后再输入，不依赖 CLI 在轮次进行中怎样排队控制行（决策 10 没写）。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import {
  Cleanups,
  controlRequestsGiven,
  expectNoReplayErrors,
  OK_LINE,
  runCli,
  setup,
  sleep,
  turnOutput,
  turnTexts,
  userTexts,
} from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

describe('cli-client / 控制指令行 / 切换模型', () => {
  test('输入 :model sonnet：调用 session.setModel（model 为 sonnet），成功后打印确认；这一行不作为消息发给 claude', async () => {
    const script = loadRecording('controls');
    const texts = turnTexts(script);
    expect(texts).toHaveLength(2);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('ping');
    await cli.waitEndMarks(1, 5000);
    const proc = agent.claudes[0]!;

    cli.writeLine(':model sonnet');
    await cli.waitStderrCount(OK_LINE, 1, 5000);
    expect(controlRequestsGiven(proc, 'set_model').map((r) => r.model)).toEqual(['sonnet']);
    // 这一行不作为消息发给 claude
    expect(userTexts(proc)).toHaveLength(1);
    expect(proc.errors).toEqual([]);
    expect(cli.running).toBe(true);
    // 确认只在标准错误，不进标准输出
    expect(cli.stdout).toBe(turnOutput(texts[0]!));

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);

  test('依次输入 :model、:effort、:mode 之后，下一行普通输入照常作为消息发送并得到回复', async () => {
    // 录制里 set_model 之后 claude 会吐出一条 isReplay 的 user 消息（"<local-command-stdout>Set model to ..."，
    // controls.jsonl 第 19 行），后面没有 result。客户端不能因此认为有一轮在进行、把下一行输入一直压着。
    const script = loadRecording('controls');
    const texts = turnTexts(script);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('ping');
    await cli.waitEndMarks(1, 5000);
    const proc = agent.claudes[0]!;
    cli.writeLine(':model sonnet');
    await cli.waitStderrCount(OK_LINE, 1, 5000);

    // 同一组的另外两种指令（录制里紧接着的两条控制请求）
    cli.writeLine(':effort low');
    await cli.waitStderrCount(OK_LINE, 2, 5000);
    expect(controlRequestsGiven(proc, 'apply_flag_settings').map((r) => r.settings)).toEqual([{ effortLevel: 'low' }]);
    cli.writeLine(':mode acceptEdits');
    await cli.waitStderrCount(OK_LINE, 3, 5000);
    expect(controlRequestsGiven(proc, 'set_permission_mode').map((r) => r.mode)).toEqual(['acceptEdits']);
    expect(userTexts(proc)).toHaveLength(1);

    // 之后的普通输入照常作为消息发送
    cli.writeLine('ping again');
    await cli.waitEndMarks(2, 5000);
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));
    expect(userTexts(proc)).toEqual(['ping', 'ping again']);
    // 确认只在标准错误，不进标准输出
    expect(cli.stdout).not.toContain(OK_LINE);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 控制指令行 / 指令失败', () => {
  test('输入 :model no-such-model，中转端返回 CONTROL_FAILED：打印错误码，不退出，继续等待输入', async () => {
    const script = loadRecording('controls-reject');
    const texts = turnTexts(script);
    expect(texts).toHaveLength(2);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('ping');
    await cli.waitEndMarks(1, 5000);
    const proc = agent.claudes[0]!;

    cli.writeLine(':model no-such-model');
    await cli.waitStderrLine('deepsea: CONTROL_FAILED', 5000);
    expect(controlRequestsGiven(proc, 'set_model').map((r) => r.model)).toEqual(['no-such-model']);
    expect(cli.countStderr(OK_LINE)).toBe(0);
    expect(userTexts(proc)).toHaveLength(1);
    // 不退出
    await sleep(200);
    expect(cli.running).toBe(true);

    // 继续等待输入：再发一条消息，照常得到回复
    cli.writeLine('ping again');
    await cli.waitEndMarks(2, 5000);
    expect(cli.stdout).toBe(turnOutput(texts[0]!) + turnOutput(texts[1]!));

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 控制指令行 / 发送以冒号开头的消息', () => {
  test('输入 ::hello：把 :hello 作为一条普通消息发送', async () => {
    const script = loadRecording('single');
    const [text] = turnTexts(script);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('::hello');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    const proc = agent.claudes[0]!;
    expect(userTexts(proc)).toEqual([':hello']);
    expect(controlRequestsGiven(proc).filter((r) => r.subtype !== 'initialize')).toEqual([]);
    expect(cli.stderrLines().filter((l) => /^deepsea: (ok|[A-Z_]+)$/.test(l))).toEqual([]);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});
