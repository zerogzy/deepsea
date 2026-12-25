// 场景测试：cli-client / 回答审批和提问
// 依据：openspec/changes/p1a-session-interaction/specs/cli-client/spec.md（ADDED「回答审批和提问」）；
// p1a design.md 决策 6（审批和提问合成为 control_request 事件，session.answer 回答；allow 没给 updatedInput 时
// 中转端填上原始 input）、决策 10（CLI 的提示和回答：
//   审批先打印一行 "deepsea: allow <工具名>? [y/n]"，再完整打印参数的 JSON（缩进格式，每行前面再加两个空格，不截短），
//   最后再打印一次 "deepsea: allow <工具名>? [y/n]"（统一审查第 2 轮安全2-1）；JSON 字符串里连续超过 8 个的空白写成 \uXXXX；
//   y 允许，n 拒绝，拒绝的 message 为 "denied by user"；
//   提问逐题打印题目和编号后的选项，输入编号选对应选项的 label，全部读完后以 {...input, answers: {题目: 回答}} 允许；
//   队首请求的提示打印之后输入的下一行才是它的回答，提示打印之前已经输入、还在排队的行仍作为普通消息，排在后面发送；
//   打印提示时有这样的行，提示之前先打印 "deepsea: <N> earlier line(s) will be handled after this request, not as its answer"
//   （统一审查第 2 轮安全2-3）；
//   在别处结束时提示 "deepsea: request <ID> settled elsewhere" 并移出队列）、决策 11（回放核对审批回答的 behavior，
//   inputMessages 记下 SDK 写入的每一行）。
// 接口 packages/cli/src/main.ts 文件头（提示写标准错误，标准输出只放回复文字和结束标记）。
//
// 做法：
// - 会话以 default 权限模式打开（chat --permission-mode default，与录制 perm-allow / perm-deny / ask-question 一致）。
// - 交给 claude 的回答从模拟 claude 的 inputMessages 里取（SDK 写入的 control_response），断言 behavior、
//   updatedInput、message、answers。回放本身也核对 behavior 和录制相同，不同就以 1 退出。
// - 审批提示：一个请求的提示是一段：开头一行 "deepsea: allow <工具名>? [y/n]"，紧跟着以两个空格开头的连续行（参数的 JSON），
//   JSON 之后紧跟着再一行同样的提示，这一行是这段的最后一行。把 JSON 那几行去掉两格拼起来，
//   按 JSON 解析后和录制里请求的 input 比较（决策 10 规定缩进格式，但没规定缩进宽度以外的空白，这里不逐字比）。
//   同一个请求的提示段只打印一次：整个标准错误里这行提示恰好出现两次，一次在 JSON 之前，一次紧跟在 JSON 之后。
//   参数里特殊字符的转义（DEL、C1、双向控制、零宽、分隔符、连续超过 8 个的空白写成 \uXXXX）由单元测试覆盖，
//   这里的录制参数里没有这些字符。
// - "deepsea: <N> earlier line(s) will be handled after this request, not as its answer"：「提示之前输入的行不算回答」两条断言
//   它在提示之前出现、N 为 1；其余测试提示之前没有排队的行，断言标准错误里没有这行说明。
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
//
// 「提示之前输入的行不算回答」：
// - 时序：用 withFaults 在录制里 claude 发出审批请求（can_use_tool 的 control_request）那一行之前等 1000 毫秒
//   （真实环境里用户抢在请求到达前输入的时机难以控制，属于"在真实录制基础上修改"，只加延迟，不改内容）。
//   发出第一条消息后，等模拟 claude 收到它、且还没吐出审批请求，并断言标准错误里还没有提示（前提断言），
//   这时写入预先输入的那一行，它一定在提示打印之前。
// - 预先输入的内容故意选成"如果被当作回答，结果和提示之后的回答不同"：提问题先输入 "1"（red），提示后输入 "2"（blue）；
//   审批先输入 "n"，提示后输入 "y"（预先的 n 被当成回答的话，回放核对 behavior 时就会报错）。
// - 和「请求在别处被回答」一样，录制里没有第二条用户消息：预先输入的那一行在这一轮结束后作为用户消息交给 claude，
//   回放记下的唯一错误就是"录制结束后又收到一条 user"。断言它在审批回答之后、作为第二条用户消息写入。
// - 打印提示时预先输入的那一行还在排队，所以提示之前要有 "deepsea: 1 earlier line(s) will be handled after this request, not as its answer"：
//   审批断言它在提示段开头那一行之前，提问断言它在题目那一行之前。
//
// 「等回答时的回复文字」（规格同一 Requirement 末句；决策 10「等回答时的输出」：队首请求的提示打印之后、到读到有效回答
// 之前，回复文字先存着不写出，之后一次写出）：
// - 录制：在 perm-allow 的基础上，在 claude 发出审批请求（can_use_tool 的 control_request）那一行之后、
//   SDK 写入审批回答那一行之前，插入 claude 输出的一段回复文字：同一条消息（api_message_id 与录制里这条消息相同）
//   里一个新的文字块，content_block_start / 两个 text_delta / content_block_stop，格式照录制里已有的文字块。
//   文字里有一行可辨认的标记文字和一行与审批提示一模一样的 "deepsea: allow Read? [y/n]"，两个增量的分界故意落在
//   假提示行的中间，用来核对写出时内容不缺。不插 assistant 消息：CLI 只在某条消息的增量没显示过时才显示完整消息的
//   文字，这里不依赖这条规则。插入后各行行号按顺序重排（属于"在真实录制基础上修改"，只加回复文字，不改原有的行）。
// - 回放规则（test-kit/src/replay.ts 文件头）：out 行由它之前最近的一条 in 行触发，插入的行之前最近的 in 行是第一条
//   用户消息，所以它们紧跟在审批请求之后吐出，不等审批回答。
// - 前提断言：测试自己的连接也订阅这个会话，等到它收到插入的标记文字的事件，并断言这个事件的序号大于审批请求事件的
//   序号；模拟 claude 也已经吐出了这一行，且还没收到任何审批回答。中转端按序号把同样的事件发给 CLI 的订阅，
//   之后再等 CLI 打印完整的提示段，并留 500 毫秒让 CLI 收完紧随其后的这几条事件（测不到 CLI 的连接本身，只能这样）。
// - 断言：回答之前标准输出里没有标记文字、没有假提示行，这一轮还没结束；标准错误最后一个完整行仍是真的审批提示
//   "deepsea: allow Bash? [y/n]"，标准错误里没有假提示。输入 y 之后，这一轮照常结束，标准输出恰好是这一轮所有
//   text_delta 拼起来的文字加结束标记（插入的文字在前、原有的 "…-perm-ok"（录制里是旧产品名开头的写法）在后），标记文字和假提示行各只出现一次。
import { afterEach, describe, expect, test } from 'vitest';
import { loadRecording, withFaults } from '../../../../test-kit/src/index.ts';
import type { ReplayScript } from '../../../../test-kit/src/index.ts';
import {
  answersGiven,
  Cleanups,
  expectNoReplayErrors,
  isControlRequest,
  emitted,
  events,
  isTextDelta,
  ok,
  outLine,
  recordedPermissionRequest,
  runCli,
  setup,
  sleep,
  turnOutput,
  turnTexts,
  userTexts,
  waitEvent,
  waitUntil,
} from './helpers.ts';
import type { Cli } from './helpers.ts';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

const ALLOW_HEADER = (tool: string): string => `deepsea: allow ${tool}? [y/n]`;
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
 * 等审批提示段出现：开头一行 "deepsea: allow <工具>? [y/n]"，之后是参数的 JSON（缩进格式，每行前面再加两个空格），
 * JSON 之后紧跟着再一行同样的提示，作为这段的最后一行。等到末尾那一行也完整写出为止。
 * 断言这个请求的提示段只打印了一次（提示行总共两行：开头一行、末尾一行），返回参数部分去掉两格拼起来后解析出的值。
 */
async function waitApprovalPrompt(cli: Cli, tool: string): Promise<unknown> {
  const header = ALLOW_HEADER(tool);
  const complete = (): boolean => {
    const lines = completeStderrLines(cli);
    const at = lines.indexOf(header);
    if (at < 0) return false;
    const body = indentedBlock(lines, at);
    return tryParse(body.join('\n')).ok && lines[at + 1 + body.length] === header;
  };
  await cli.waitFor(complete, 5000, `approval prompt for ${tool} with its JSON arguments and the closing prompt line`);
  const lines = completeStderrLines(cli);
  const at = lines.indexOf(header);
  const body = indentedBlock(lines, at);
  const trailerAt = at + 1 + body.length;
  // 缩进格式：参数是对象，不止一行，首尾是花括号
  expect(body.length, `arguments not printed as indented JSON\n${cli.describe()}`).toBeGreaterThan(1);
  expect(body[0]).toBe('{');
  expect(body[body.length - 1]).toBe('}');
  // 末尾那一行紧跟在 JSON 之后，是这段的最后一行（之后不再有属于这段的缩进行）
  expect(lines[trailerAt], `closing prompt line missing after the JSON\n${cli.describe()}`).toBe(header);
  if (trailerAt + 1 < lines.length) expect(lines[trailerAt + 1]!.startsWith('  ')).toBe(false);
  // 这个请求的提示段只打印了一次：提示行恰好两行，一行在 JSON 之前，一行紧跟在 JSON 之后
  const headerAts = lines.flatMap((l, i) => (l === header ? [i] : []));
  expect(headerAts, `approval prompt segment printed more than once\n${cli.describe()}`).toEqual([at, trailerAt]);
  return JSON.parse(body.join('\n'));
}

const EARLIER_NOTICE = (n: number): string => `deepsea: ${n} earlier line(s) will be handled after this request, not as its answer`;
const EARLIER_NOTICE_PATTERN = /earlier line\(s\) will be handled after this request/;

/** 断言标准错误里没有"预先输入的行之后才处理、不作为回答"的说明（提示之前没有排队的行）。 */
function expectNoEarlierNotice(cli: Cli): void {
  expect(cli.stderr, `unexpected earlier-lines notice\n${cli.describe()}`).not.toMatch(EARLIER_NOTICE_PATTERN);
}

/** 断言 "deepsea: <n> earlier line(s) ..." 恰好出现一次，且在第一个满足 isPrompt 的标准错误行之前。 */
function expectEarlierNoticeBefore(cli: Cli, n: number, isPrompt: (line: string) => boolean): void {
  const lines = completeStderrLines(cli);
  const noticeAts = lines.flatMap((l, i) => (l === EARLIER_NOTICE(n) ? [i] : []));
  expect(noticeAts, `earlier-lines notice not printed exactly once\n${cli.describe()}`).toHaveLength(1);
  const promptAt = lines.findIndex(isPrompt);
  expect(promptAt, `prompt line not found\n${cli.describe()}`).toBeGreaterThanOrEqual(0);
  expect(noticeAts[0]!, `earlier-lines notice not printed before the prompt\n${cli.describe()}`).toBeLessThan(promptAt);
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
    // 提示之前没有排队的行，不打印"之后才处理、不作为回答"的说明
    expectNoEarlierNotice(cli);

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
    expectNoEarlierNotice(cli);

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
    expectNoEarlierNotice(cli);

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
    await cli.waitStderrLine(`deepsea: request ${requestId} settled elsewhere`, 5000);
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));
    const proc = agent.claudes[0]!;
    expect(proc.errors).toEqual([]);
    // 提示之前没有排队的行，不打印"之后才处理、不作为回答"的说明
    expectNoEarlierNotice(cli);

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

/** 录制里审批请求（can_use_tool 的 control_request）那一行之前等 ms 毫秒，见文件头「提示之前输入的行不算回答」。 */
function delayPermissionRequest(name: string, ms: number) {
  const base = loadRecording(name);
  const requestLine = outLine(base, isControlRequest);
  return withFaults(base, [{ kind: 'delay', beforeLine: requestLine, ms }]);
}

/** SDK 写入模拟 claude 的各行里，第一个满足条件的下标。 */
function inputIndex(proc: { inputMessages: any[] }, pred: (m: any) => boolean, nth = 0): number {
  let seen = 0;
  for (let i = 0; i < proc.inputMessages.length; i++) {
    if (pred(proc.inputMessages[i]) && seen++ === nth) return i;
  }
  return -1;
}

describe('cli-client / 回答审批和提问 / 提示之前输入的行不算回答', () => {
  test('一轮进行中先输入一行文字，之后 AskUserQuestion 提问：这行不作为回答；打印题目后读到的下一行才是回答，先输入的那行在这一轮结束后作为普通消息发送', async () => {
    const script = delayPermissionRequest('ask-question', 1000);
    const [text] = turnTexts(script);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('AskUserQuestion');
    const q = (request.request.input.questions as Array<{ question: string; options: Array<{ label: string }> }>)[0]!;
    expect(q.options.map((o) => o.label)).toEqual(['red', 'blue']);
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('ask me');

    // 前提：claude 已经收到第一条消息，这一轮在进行中；审批请求还没发出，标准错误里也还没有题目
    await waitUntil(() => agent.claudes.length > 0 && userTexts(agent.claudes[0]!).length === 1, 5000, 'first message delivered to claude');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, isControlRequest), 'question was sent before the early line; timing precondition broken').toBe(false);
    expect(cli.stderr).not.toContain(q.question);
    // 预先输入 "1"：如果被当作回答，选的是 red
    cli.writeLine('1');

    // 题目和选项打印出来
    await cli.waitFor(() => cli.stderr.includes(q.question), 5000, 'question on stderr');
    await cli.waitFor(() => /\b2\b[^\n]*\bblue\b/.test(cli.stderr), 5000, 'numbered options on stderr');
    // 预先输入的那一行还在排队：题目之前先说明它之后才处理、不作为回答
    expectEarlierNoticeBefore(cli, 1, (l) => l.includes(q.question));
    // 预先输入的那一行没有作为回答发给 claude
    expect(answersGiven(proc)).toHaveLength(0);

    // 打印题目后输入的这一行才是回答
    cli.writeLine('2');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('allow');
    expect(answers[0].updatedInput?.answers).toEqual({ [q.question]: 'blue' });
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);

    // 先输入的那行在这一轮结束后作为普通消息发送：第二条用户消息，写在审批回答之后
    await waitUntil(() => userTexts(proc).length >= 2, 5000, 'early line delivered to claude as a user message');
    expect(userTexts(proc)).toEqual(['ask me', '1']);
    const answerAt = inputIndex(proc, (m) => m?.type === 'control_response');
    const earlyAt = inputIndex(proc, (m) => m?.type === 'user', 1);
    expect(answerAt).toBeGreaterThanOrEqual(0);
    expect(earlyAt).toBeGreaterThan(answerAt);
    // 见文件头：录制里没有第二条用户消息，回放记下的唯一错误就是这条消息本身
    expect(proc.errors).toEqual([`unexpected input after the end of ${script.name}: user`]);
    expect(answersGiven(proc)).toHaveLength(1);
  }, 20_000);

  test('审批请求到达前先输入 n：不作为回答；提示打印后输入的 y 才是回答（允许），先输入的 n 在这一轮结束后作为普通消息发送', async () => {
    const script = delayPermissionRequest('perm-allow', 1000);
    const [text] = turnTexts(script);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('Bash');
    const { agent, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    await cli.sessionPrompt();
    cli.writeLine('run the command');

    // 前提：claude 已经收到第一条消息；审批请求还没发出，标准错误里还没有审批提示
    await waitUntil(() => agent.claudes.length > 0 && userTexts(agent.claudes[0]!).length === 1, 5000, 'first message delivered to claude');
    const proc = agent.claudes[0]!;
    expect(emitted(proc, isControlRequest), 'approval request was sent before the early line; timing precondition broken').toBe(false);
    expect(approvalPromptShown(cli, 'Bash')).toBe(false);
    // 预先输入 "n"：如果被当作回答就是拒绝，和录制的 allow 不同，回放会报错
    cli.writeLine('n');

    expect(await waitApprovalPrompt(cli, 'Bash')).toEqual(request.request.input);
    // 预先输入的那一行还在排队：提示段开头那一行之前先说明它之后才处理、不作为回答
    expectEarlierNoticeBefore(cli, 1, (l) => l === ALLOW_HEADER('Bash'));
    // 预先输入的那一行没有作为回答发给 claude
    expect(answersGiven(proc)).toHaveLength(0);

    cli.writeLine('y');
    await cli.waitEndMarks(1, 5000);
    expect(cli.stdout).toBe(turnOutput(text!));

    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('allow');
    expect(answers[0].updatedInput).toEqual(request.request.input);
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);

    await waitUntil(() => userTexts(proc).length >= 2, 5000, 'early line delivered to claude as a user message');
    expect(userTexts(proc)).toEqual(['run the command', 'n']);
    const answerAt = inputIndex(proc, (m) => m?.type === 'control_response');
    const earlyAt = inputIndex(proc, (m) => m?.type === 'user', 1);
    expect(answerAt).toBeGreaterThanOrEqual(0);
    expect(earlyAt).toBeGreaterThan(answerAt);
    expect(proc.errors).toEqual([`unexpected input after the end of ${script.name}: user`]);
    expect(answersGiven(proc)).toHaveLength(1);
  }, 20_000);
});

/** 插入的回复文字里可辨认的标记行。 */
const WAIT_MARKER = 'deepsea-wait-marker: reply text written while the approval prompt is open';
/** 插入的回复文字里和审批提示一模一样的假提示行。 */
const FAKE_PROMPT = ALLOW_HEADER('Read');

/**
 * 见文件头「等回答时的回复文字」：在录制 name 的审批请求那一行之后插入一个文字块（content_block_start、
 * 每个 deltas 一条 text_delta、content_block_stop），属于录制里审批请求之前最后一条消息；插入后行号按顺序重排。
 */
function insertTextAfterPermissionRequest(name: string, deltas: string[]): ReplayScript {
  const base = loadRecording(name);
  const requestLine = outLine(base, isControlRequest);
  const before = base.lines.filter((l) => l.dir === 'out' && l.fileLine < requestLine).map((l) => JSON.parse(l.line));
  const last = [...before].reverse().find((m) => m.type === 'stream_event');
  expect(last, `${name}: no stream_event before the permission request`).toBeDefined();
  const messageId = last.api_message_id as string;
  const sessionId = last.session_id as string;
  const index =
    Math.max(...before.filter((m) => m.type === 'stream_event' && m.api_message_id === messageId && typeof m.event?.index === 'number').map((m) => m.event.index as number)) + 1;
  let n = 0;
  const wrap = (event: Record<string, unknown>): string =>
    JSON.stringify({
      type: 'stream_event',
      event,
      session_id: sessionId,
      parent_tool_use_id: null,
      uuid: `00000000-0000-4000-8000-0000000009${String(++n).padStart(2, '0')}`,
      api_message_id: messageId,
    });
  const inserted = [
    wrap({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }),
    ...deltas.map((text) => wrap({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })),
    wrap({ type: 'content_block_stop', index }),
  ];
  const lines: ReplayScript['lines'] = [];
  for (const l of base.lines) {
    lines.push(l);
    if (l.fileLine === requestLine) for (const line of inserted) lines.push({ fileLine: 0, t: l.t, dir: 'out', line });
  }
  // 第 1 行是 meta，录制的行从第 2 行起
  return { ...base, lines: lines.map((l, i) => ({ ...l, fileLine: i + 2 })), faults: [] };
}

const isMarkerDelta = (m: any): boolean => isTextDelta(m) && (m.event.delta.text as string).includes(WAIT_MARKER);

describe('cli-client / 回答审批和提问 / 等回答时的回复文字', () => {
  test('审批提示打印之后、用户回答之前 claude 输出了一段含假提示行的回复文字：回答之前不显示，标准错误最后一行仍是真提示；输入 y 之后才显示，内容不缺、只出现一次', async () => {
    // 两个增量的分界落在假提示行中间
    const split = FAKE_PROMPT.indexOf('Read') + 2;
    const insertedText = `${WAIT_MARKER}\n${FAKE_PROMPT}\n`;
    const script = insertTextAfterPermissionRequest('perm-allow', [
      `${WAIT_MARKER}\n${FAKE_PROMPT.slice(0, split)}`,
      `${FAKE_PROMPT.slice(split)}\n`,
    ]);
    const [text] = turnTexts(script);
    // 前提：插入的文字在这一轮里，排在原有的回复文字前面
    expect(text!.startsWith(insertedText)).toBe(true);
    expect(text!.length).toBeGreaterThan(insertedText.length);
    const request = recordedPermissionRequest(script);
    expect(request.request.tool_name).toBe('Bash');
    const { agent, client, connArgs, env } = await setup(cleanups, { claude: script });

    const cli = runCli(['chat', '--permission-mode', 'default', ...connArgs], env, cleanups);
    const { sid } = await cli.sessionPrompt();
    await ok(client, 'session.subscribe', { sid, afterSeq: 0 });
    cli.writeLine('run the command');

    // 前提：插入的文字在审批请求之后、审批回答之前已经由 claude 吐出并由中转端作为事件发出
    const req = await waitEvent(client, sid, isControlRequest);
    const marker = await waitEvent(client, sid, isMarkerDelta);
    expect(marker.seq, 'inserted text must come after the permission request').toBeGreaterThan(req.seq);
    const proc = agent.claudes[0]!;
    expect(emitted(proc, isMarkerDelta)).toBe(true);
    expect(answersGiven(proc), 'approval answered before the inserted text was sent; precondition broken').toHaveLength(0);
    // 插入的文字块的增量全部发出：审批请求之后的 text_delta 拼起来正好是插入的文字，没有拖到回答之后
    const deltasAfterRequest = (): string =>
      events(client, sid)
        .filter((e) => e.seq > req.seq && isTextDelta(e.msg))
        .map((e) => e.msg.event.delta.text as string)
        .join('');
    await waitUntil(() => deltasAfterRequest().length >= insertedText.length, 5000, 'inserted reply text delivered as events');
    expect(deltasAfterRequest()).toBe(insertedText);
    expect(answersGiven(proc)).toHaveLength(0);

    expect(await waitApprovalPrompt(cli, 'Bash')).toEqual(request.request.input);
    // CLI 的订阅按同样的顺序收到这几条事件；留一点时间让它收完（见文件头）
    await sleep(500);

    // 回答之前：回复文字不显示，这一轮还没结束；标准错误最后一行仍是真的审批提示
    expect(cli.stdout, `reply text shown before the answer\n${cli.describe()}`).not.toContain(WAIT_MARKER);
    expect(cli.stdout, `fake prompt shown before the answer\n${cli.describe()}`).not.toContain(FAKE_PROMPT);
    expect(cli.endMarks()).toBe(0);
    const lines = completeStderrLines(cli);
    expect(lines[lines.length - 1], `last stderr line is not the real prompt\n${cli.describe()}`).toBe(ALLOW_HEADER('Bash'));
    expect(cli.stderr.endsWith('\n')).toBe(true);
    expect(cli.stderr).not.toContain(FAKE_PROMPT);
    expect(answersGiven(proc)).toHaveLength(0);

    cli.writeLine('y');
    await cli.waitEndMarks(1, 5000);
    // 回答之后：文字完整写出，只出现一次，这一轮照常结束
    expect(cli.stdout).toBe(turnOutput(text!));
    expect(cli.stdout.split(WAIT_MARKER)).toHaveLength(2);
    expect(cli.stdout.split(FAKE_PROMPT)).toHaveLength(2);
    expect(cli.stderr).not.toContain(FAKE_PROMPT);

    const answers = answersGiven(proc);
    expect(answers).toHaveLength(1);
    expect(answers[0].behavior).toBe('allow');
    expect(answers[0].updatedInput).toEqual(request.request.input);
    expect(userTexts(proc)).toHaveLength(1);
    expect(cli.stderr).not.toContain(SETTLED_ELSEWHERE);
    expectNoEarlierNotice(cli);

    cli.endInput();
    expect((await cli.waitExit(5000)).code).toBe(0);
    expectNoReplayErrors(agent);
  }, 20_000);
});
