// 场景测试（桥接集成层）：desktop-client「新建对话」「流式显示回复」「显示思考摘要」「回复中追加消息」
// （p1c design.md 决策 5、14，tasks 10.6）。界面上看得到的部分在 chat-basic.ui.test.ts、chat-thinking.ui.test.ts。
//
// 造数据：
// - claude 用回放：single（回复 pong）、bash（调用 Bash）、thinking（先思考再回复）、midturn（前台等 8 秒时追加一条）；
//   发的消息照录制里的用户输入原文；回复文本、工具参数、花费、思考文字都从录制里读；
// - 直接构造 SessionBridge，断言它发出的 ev 的顺序和内容；中转端收到的参数看 RPC 记录；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）；"安静满 3 秒"按默认值测的在 chat-turn.int.test.ts。
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { bridgeEnv, evType, FAST_QUIET_MS, indexOfEv, textOf, BRIDGE_WAIT_MS } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, messageText, norm, recording, results, toolResultOf, userInputText, waitRpc } from './chat-recording.ts';

const env = bridgeEnv();

// ---------- 新建对话 ----------

test('新建对话 / 选好设置后发第一条消息', async () => {
  const script = recording('single');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const d = path.join(c.be.sandbox.home, 'deepsea-work');
  mkdirSync(d, { recursive: true });
  const text = userInputText(script);
  const r = await c.run({ prompt: text, cwd: d, model: 'haiku', effort: 'low', perm: 'manual', plan: false });

  const opens = c.rpcs('session.open');
  expect(opens.length).toBe(1);
  expect(opens[0]!.params).toMatchObject({ cwd: d, model: 'haiku', effort: 'low', permissionMode: 'default' });
  const send = await waitRpc(c.rpcs, 'session.send', BRIDGE_WAIT_MS);
  const methods = c.rpcs().map((x) => x.method);
  expect(methods.indexOf('session.send')).toBeGreaterThan(methods.indexOf('session.open'));
  expect(send.sid).toBe(r.sid);
  expect(messageText(send.message)).toBe(text);
  expect(r.opened).toBe(true);
  // 界面要存进本机记录的 sid
  expect(c.evs().find(evType('bound'))).toEqual({ type: 'bound', sid: r.sid, claudeSessionId: r.claudeSessionId });
  await c.waitEv(evType('end'), ' end');
  expectReplayClean(c.replay);
});

test('新建对话 / 打开计划模式', async () => {
  const script = recording('single');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run({ perm: 'auto', plan: true });
  const opens = c.rpcs('session.open');
  expect(opens.length).toBe(1);
  expect(opens[0]!.params.permissionMode).toBe('plan');
  await c.waitEv(evType('end'), ' end');
  expectReplayClean(c.replay);
});

// ---------- 流式显示回复 ----------

test('流式显示回复 / 单轮回复', async () => {
  const script = recording('single');
  const [result] = results(script);
  expect(results(script).length).toBe(1);
  const reply = String(result!.obj.result);
  expect(reply).toBe('pong');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');

  const evs = c.evs();
  expect(textOf(evs)).toBe(reply);
  // 花费：usage 的 cost 等于 result 的 total_cost_usd
  const usage = evs.filter(evType('usage'));
  expect(usage.length).toBe(1);
  expect(usage[0]!.cost).toBe(result!.obj.total_cost_usd);
  // 顺序：回复文本 → result → end，end 只有一次
  const iText = indexOfEv(evs, evType('text'));
  const iResult = indexOfEv(evs, evType('result'));
  const iEnd = indexOfEv(evs, evType('end'));
  expect(iText).toBeGreaterThanOrEqual(0);
  expect(iResult).toBeGreaterThan(iText);
  expect(iEnd).toBeGreaterThan(iResult);
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(evs[iResult]).toMatchObject({ isError: false, text: reply });
  // 一轮结束后不再算在一轮中（界面据此回到可以发送的状态）
  expect(c.bridge.alive()).not.toContain(c.conv);
  expectReplayClean(c.replay);
});

test('流式显示回复 / 工具调用', async () => {
  const script = recording('bash');
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse?.name).toBe('Bash');
  const toolResult = toolResultOf(script, String(toolUse!.id));
  expect(typeof toolResult?.content).toBe('string');
  const resultText = String(toolResult!.content);
  const replyText = assistantBlocks(script, 'text').map((b) => String(b.text)).join('');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');

  const evs = c.evs();
  const tools = evs.filter(evType('tool'));
  expect(tools.length).toBe(1);
  expect(tools[0]).toMatchObject({ id: toolUse!.id, name: 'Bash', input: { command: toolUse!.input.command } });
  const toolResults = evs.filter(evType('tool_result'));
  expect(toolResults.length).toBe(1);
  expect(toolResults[0]).toMatchObject({ id: toolUse!.id, isError: false });
  expect(String(toolResults[0]!.preview)).toContain(resultText);
  // 顺序：工具调用 → 工具结果 → 回复文本
  const iTool = indexOfEv(evs, evType('tool'));
  const iToolResult = indexOfEv(evs, evType('tool_result'));
  expect(iToolResult).toBeGreaterThan(iTool);
  expect(indexOfEv(evs, evType('text'))).toBeGreaterThan(iToolResult);
  expect(textOf(evs)).toBe(replyText);
  expectReplayClean(c.replay);
});

// ---------- 显示思考摘要 ----------

test('显示思考摘要 / 思考摘要', async () => {
  const script = recording('thinking');
  const thinking = assistantBlocks(script, 'thinking').map((b) => String(b.thinking)).filter((t) => t.trim() !== '');
  expect(thinking.length).toBe(1);
  const replyText = assistantBlocks(script, 'text').map((b) => String(b.text)).join('');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');

  const evs = c.evs();
  const iThinking = indexOfEv(evs, evType('thinking'));
  const iText = indexOfEv(evs, evType('text'));
  expect(iThinking).toBeGreaterThanOrEqual(0);
  // 思考块在回复文本之前，内容是录制里的思考文字
  expect(iText).toBeGreaterThan(iThinking);
  const deltas = evs.map((e, i) => ({ e, i })).filter(({ e }) => e.type === 'thinkdelta');
  expect(deltas.length).toBeGreaterThan(0);
  for (const { i } of deltas) {
    expect(i).toBeGreaterThan(iThinking);
    expect(i).toBeLessThan(iText);
  }
  expect(norm(deltas.map(({ e }) => String(e.text)).join(''))).toBe(norm(thinking[0]!));
  expect(textOf(evs)).toBe(replyText);
  expectReplayClean(c.replay);
});

// ---------- 回复中追加消息 ----------

test('回复中追加消息 / 中途插话', async () => {
  const script = recording('midturn');
  const replyText = assistantBlocks(script, 'text').map((b) => String(b.text)).join('');
  expect(results(script).length).toBe(1);
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse).toBeDefined();
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  // 回复进行中：前台的 Bash 已经发出（回放停在录制里第二条用户消息之前）
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === toolUse!.id, ' 前台 Bash 的 tool');
  expect(c.bridge.alive()).toContain(c.conv);
  await c.bridge.input(c.conv, userInputText(script, 1));

  await expect.poll(() => c.rpcs('session.send').length, { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe(2);
  const [first, second] = c.rpcs('session.send');
  expect(second!.params.sid).toBe(first!.params.sid);
  expect(messageText(second!.params.message)).toBe(userInputText(script, 1));
  // 追加不再开会话
  expect(c.rpcs('session.open').length).toBe(1);

  await c.waitEv(evType('end'), ' end');
  const evs = c.evs();
  // 只显示一次结束：一个 result、一个 end，end 在 result 之后；没有"不是这个窗口发起的一轮"
  expect(evs.filter(evType('result')).length).toBe(1);
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(indexOfEv(evs, evType('end'))).toBeGreaterThan(indexOfEv(evs, evType('result')));
  expect(evs.filter(evType('turn'))).toEqual([]);
  expect(textOf(evs)).toBe(replyText);
  expect(c.bridge.alive()).not.toContain(c.conv);
  expectReplayClean(c.replay);
});
