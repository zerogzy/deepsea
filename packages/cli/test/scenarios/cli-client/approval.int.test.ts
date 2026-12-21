// 场景测试：cli-client / 回答审批和提问
// 依据：openspec/changes/p1a-session-interaction/specs/cli-client/spec.md（ADDED「回答审批和提问」）；
// p1a design.md 决策 6（审批和提问合成为 control_request 事件，session.answer 回答；allow 没给 updatedInput 时
// 中转端填上原始 input）、决策 10（CLI 的提示和回答：
//   审批先打印一行 "moor: allow <工具名>? [y/n]"，再完整打印参数的 JSON（缩进格式，每行前面再加两个空格，不截短），
//   y 允许，n 拒绝，拒绝的 message 为 "denied by user"；
//   提问逐题打印题目和编号后的选项，输入编号选对应选项的 label，全部读完后以 {answers: {题目: 回答}} 允许；
//   在别处结束时提示 "moor: request <ID> settled elsewhere" 并移出队列）、决策 11（回放核对审批回答的 behavior，
//   inputMessages 记下 SDK 写入的每一行）。
// 接口 packages/cli/src/main.ts 文件头（提示写标准错误，标准输出只放回复文字和结束标记）。
//
// 做法：
// - 会话以 default 权限模式打开（chat --permission-mode default，与录制 perm-allow / perm-deny / ask-question 一致）。
// - 交给 claude 的回答从模拟 claude 的 inputMessages 里取（SDK 写入的 control_response），断言 behavior、
//   updatedInput、message、answers。回放本身也核对 behavior 和录制相同，不同就以 1 退出。
// - 审批提示：找到 "moor: allow <工具名>? [y/n]" 那一行，把紧跟着的、以两个空格开头的连续行去掉两格拼起来，
//   按 JSON 解析后和录制里请求的 input 比较（决策 10 规定缩进格式，但没规定缩进宽度以外的空白，这里不逐字比）。
//   参数里特殊字符的转义（DEL、C1、双向控制、零宽、分隔符写成 \uXXXX）由单元测试覆盖，这里的录制参数里没有这些字符。
// - 提问的显示格式决策 10 只写了"题目和编号后的选项"，这里只断言题目出现、选项带编号 1、2，按这个顺序。
// - 本连接自己回答的请求不该提示"在别处结束"：批准、拒绝、提问三条断言标准错误里没有 "settled elsewhere"。
//
// 「请求在别处被回答」和录制的对应：perm-allow 录制只有 initialize → user → answer:allow，没有第二条用户消息。
// 规格要求"之后输入的一行作为普通消息发送"，这一行交给 claude 时回放必然报"录制结束后的输入"并以 1 退出。
// 现有录制里没有"审批之后再发一轮"的，不另外拼接录制；这里改为断言：
//   (1) 别处的回答（allow）和录制一致，回放在这一步没有错误，这一轮正常结束并出现结束标记；
//   (2) 之后输入的那一行（故意用 "y"，如果被当成回答就会去调 session.answer）作为一条用户消息交给了 claude，
//       回放记下的唯一错误正是"录制结束后又收到一条 user"——证明它是普通消息，不是回答；
//   (3) claude 只收到过一次审批回答（别处的那一次），CLI 没有再回答。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording } from '../../../../test-kit/src/index.ts';
import {
  answersGiven,
  Cleanups,
  expectNoReplayErrors,
  isControlRequest,
  ok,
  recordedPermissionRequest,
  runCli,
  setup,
  turnOutput,
  turnTexts,
  userTexts,
  waitEvent,
  waitUntil,
} from './helpers.ts';
import type { Cli } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const ALLOW_HEADER = (tool: string): string => `moor: allow ${tool}? [y/n]`;
const SETTLED_ELSEWHERE = 'settled elsewhere';

/**
 * 标准错误里已经完整写出（以换行结尾）的行，不去掉空行，保持相邻关系。
 * 参数 JSON 的行必须紧跟在提示行后面，所以这里不用 stderrLines()（它会去掉空行）。
 */
function completeStderrLines(cli: Cli): string[] {
  const end = cli.stderr.lastIndexOf('\n');
  if (end < 0) return [];
  return cli.stderr.slice(0, end).split('\n').map((l) => l.replace(/\r$/, ''));
}

/** 第 index 行提示之后、以两个空格开头的连续行，去掉两格。 */
function indentedBlock(lines: string[], index: number): string[] {
  const body: string[] = [];
  for (let i = index + 1; i < lines.length && lines[i]!.startsWith('  '); i++) body.push(lines[i]!.slice(2));
  return body;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** 标准错误里是否已经出现这个工具的审批提示行。 */
function approvalPromptShown(cli: Cli, tool: string): boolean {
  return cli.stderrLines().some((l) => l === ALLOW_HEADER(tool));
}

/**
 * 等审批提示出现：一行 "moor: allow <工具>? [y/n]"，之后是参数的 JSON（缩进格式，每行前面再加两个空格）。
 * 返回参数部分去掉两格拼起来后解析出的值。等到参数的 JSON 完整写出（能解析）为止。
 */
async function waitApprovalPrompt(cli: Cli, tool: string): Promise<unknown> {
  const header = ALLOW_HEADER(tool);
  const parsed = (): ReturnType<typeof tryParse> => {
    const lines = completeStderrLines(cli);
    const at = lines.indexOf(header);
    if (at < 0) return { ok: false };
    return tryParse(indentedBlock(lines, at).join('\n'));
  };
  await cli.waitFor(() => parsed().ok, 5000, `approval prompt for ${tool} with its JSON arguments`);
  const lines = completeStderrLines(cli);
  expect(lines.filter((l) => l === header), 'approval prompt printed more than once').toHaveLength(1);
  const body = indentedBlock(lines, lines.indexOf(header));
  // 缩进格式：参数是对象，不止一行，首尾是花括号
  expect(body.length, `arguments not printed as indented JSON\n${cli.describe()}`).toBeGreaterThan(1);
  expect(body[0]).toBe('{');
  expect(body[body.length - 1]).toBe('}');
  return JSON.parse(body.join('\n'));
}

describe('cli-client / 回答审批和提问 / 批准一次工具调用', () => {
  test('default 模式下 claude 请求批准 Bash，用户输入 y：以允许回答；这一轮接着进行，结束后出现结束标记', async () => {
    const script = loadRecording('perm-allow');
    const [text] = turnTexts(script);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('Bash');
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('run the command');

    // 标准错误打印请求的内容和回答方式
    expect(await waitApprovalPrompt(cli, 'Bash')).toEqual(request.request.input);
    // 提示不进标准输出，这一轮还没结束
    expect(cli.stdout).not.toContain(ALLOW_HEADER('Bash'));
    expect(cli.endMarks()).toBe(0);

    cli.writeLine('y');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    // 交给 claude 的是允许，参数为原始 input；这一行 y 没有作为消息发出
    const proc = agent.claudes[0]!;
    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('allow');
    expect(answers[0].updatedInput).toEqual(request.request.input);
    expect(userTexts(proc)).toHaveLength(1);
    // 本连接自己回答的请求，不提示在别处结束
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 回答审批和提问 / 拒绝一次工具调用', () => {
  test('claude 请求批准 Bash，用户输入 n：以拒绝回答（message 为 denied by user）；这一轮结束后出现结束标记', async () => {
    const script = loadRecording('perm-deny');
    const [text] = turnTexts(script);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('Bash');
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('run the command');
    expect(await waitApprovalPrompt(cli, 'Bash')).toEqual(request.request.input);

    cli.writeLine('n');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    const proc = agent.claudes[0]!;
    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('deny');
    expect(answers[0].message).toBe('denied by user');
    expect(userTexts(proc)).toHaveLength(1);
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 回答审批和提问 / 回答提问', () => {
  test('AskUserQuestion 提了一个有两个选项的问题，用户输入 2：以允许回答，answers 里是第 2 个选项的 label；这一轮结束后出现结束标记', async () => {
    const script = loadRecording('ask-question');
    const [text] = turnTexts(script);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('AskUserQuestion');
    const questions = request.request.input.questions as Array<{ question: string; options: Array<{ label: string }>; multiSelect: boolean }>;
    expect(questions).toHaveLength(1);
    const q = questions[0]!;
    expect(q.multiSelect).toBe(false);
    expect(q.options.map((o) => o.label)).toEqual(['red', 'blue']);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('ask me');

    // 题目和编号后的选项打印在标准错误，按选项顺序
    await cli.waitFor(() => cli.stderr.includes(q.question), 5000, 'question on stderr');
    await cli.waitFor(() => /\b2\b[^\n]*\bblue\b/.test(cli.stderr), 5000, 'numbered options on stderr');
    const after = cli.stderr.slice(cli.stderr.indexOf(q.question));
    const red = after.search(/\b1\b[^\n]*\bred\b/);
    const blue = after.search(/\b2\b[^\n]*\bblue\b/);
    expect(red, `option 1 red not shown\n${cli.describe()}`).toBeGreaterThanOrEqual(0);
    expect(blue).toBeGreaterThan(red);
    expect(cli.stdout).not.toContain(q.question);

    cli.writeLine('2');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    const proc = agent.claudes[0]!;
    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('allow');
    expect(answers[0].updatedInput?.answers).toEqual({ [q.question]: 'blue' });
    expect(userTexts(proc)).toHaveLength(1);
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});

describe('cli-client / 回答审批和提问 / 请求在别处被回答', () => {
  test('等用户回答时另一个使用端先回答了：提示请求已在别处结束；接下来输入的一行作为普通消息发送', async () => {
    const script = loadRecording('perm-allow');
    const [text] = turnTexts(script);
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    const { sid } = await cli.sessionPrompt();
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    cli.writeLine('run the command');

    // 客户端正在等用户回答这个请求
    const req = await waitEvent(client, sid, isControlRequest);
    const requestId = req.msg.request_id as string;
    await waitApprovalPrompt(cli, 'Bash');

    // 另一个使用端（测试自己的连接）先回答了它；和录制一致，用 allow
    await ok(client, 'session.answer', { sid, requestId, response: { behavior: 'allow' } });

    // 提示这个请求已在别处结束；这一轮照常结束
    await cli.waitStderrLine(`moor: request ${requestId} settled elsewhere`, 5000);
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));
    const proc = agent.claudes[0]!;
    expect(proc.errors).toEqual([]);

    // 接下来输入的一行作为普通消息发送，不再当作回答
    cli.writeLine('y');
    await waitUntil(() => userTexts(proc).length >= 2, 5000, 'second line delivered to claude as a user message');
    expect(userTexts(proc)[1]).toBe('y');
    // 见文件头：录制里没有第二条用户消息，回放记下的唯一错误就是这条消息本身
    expect(proc.errors).toEqual([`unexpected input after the end of ${script.name}: user`]);
    // claude 只收到过别处的那一次回答
    expect(answersGiven(proc)).toHaveLength(1);
  }, 20_000);
});
