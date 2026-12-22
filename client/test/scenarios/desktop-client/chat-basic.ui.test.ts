// 场景测试（界面层）：desktop-client「新建对话」「流式显示回复」「回复中追加消息」（p1c design.md 决策 5、14，tasks 10.6）。
// 只测界面上才看得到的：设置能选、消息能发、回复和工具卡片渲染出来。ev 的翻译、参数映射在 chat-basic.int.test.ts；
// 「显示思考摘要」要关掉应用查数据目录，在 chat-thinking.ui.test.ts。
//
// 造数据：
// - 共用一套后端和一个已登录的应用（sharedChat），每个用例换回放、新建对话；
// - claude 用回放：single（回复 pong）、bash（调用 Bash）、midturn（前台等 8 秒时追加一条）；
//   发的消息照录制里的用户输入原文；回复文本、工具参数、花费都从录制里读；
// - 新建对话的工作目录 D 用沙箱里建好的目录（测试里中转端跑在宿主机上，VM 上的绝对路径就是宿主机的绝对路径）。
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  costText,
  expectText,
  hidden,
  ids,
  messageText,
  newChat,
  norm,
  recording,
  results,
  send,
  sharedChat,
  toolResultOf,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';

const chat = sharedChat();

// ---------- 新建对话 ----------

test('新建对话 / 选好设置后发第一条消息', async () => {
  const script = recording('single');
  await chat([script], async ({ be, rpcs, w }) => {
    const d = path.join(be.sandbox.home, 'moor-work');
    mkdirSync(d, { recursive: true });
    await newChat(w, { cwd: d, model: 'haiku', effort: 'low', permissionMode: 'default', planMode: false });
    const text = userInputText(script);
    await send(w, text);

    const open = await waitRpc(rpcs, 'session.open');
    expect(open.cwd).toBe(d);
    expect(open.model).toBe('haiku');
    expect(open.effort).toBe('low');
    expect(open.permissionMode).toBe('default');
    const sendParams = await waitRpc(rpcs, 'session.send');
    const methods = rpcs().map((r) => r.method);
    expect(methods.indexOf('session.send')).toBeGreaterThan(methods.indexOf('session.open'));
    expect(messageText(sendParams.message)).toBe(text);
    // 用户消息显示在回复区
    await expectText(w.getByTestId(ids.messages.user), (t) => norm(t).includes(norm(text)), '回复区应显示发出的消息');
  });
});

// ---------- 流式显示回复 ----------

test('流式显示回复 / 单轮回复', async () => {
  const script = recording('single');
  const [result] = results(script);
  const reply = String(result!.obj.result);
  expect(reply).toBe('pong');
  await chat([script], async ({ w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    await expectText(w.getByTestId(ids.messages.assistant), (t) => norm(t) === reply, `回复区应出现"${reply}"`);
    await waitTurnEnd(w);
    const cost = costText(result!.obj);
    await expectText(w.getByTestId(ids.messages.turnCost), (t) => t.includes(cost), `花费应显示 ${cost}`);
    // 输入框可以再次发送（只检查可用，不真的发：录制里只有一轮）
    const input = w.getByTestId(ids.composer.input);
    expect(await input.isEditable()).toBe(true);
    await input.fill('moor-test next message');
    expect(await w.getByTestId(ids.composer.send).isEnabled()).toBe(true);
    expect(await w.getByTestId(ids.composer.running).isVisible()).toBe(false);
    await input.fill('');
  });
});

test('流式显示回复 / 工具调用', async () => {
  const script = recording('bash');
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse?.name).toBe('Bash');
  const command = String(toolUse!.input.command);
  const toolResult = toolResultOf(script, String(toolUse!.id));
  expect(typeof toolResult?.content).toBe('string');
  const resultText = String(toolResult!.content);
  await chat([script], async ({ w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const card = byAttr(w, ids.messages.toolCall, ATTRS.tool, 'Bash');
    await visible(card);
    await expectText(card.getByTestId(ids.messages.toolInput), (t) => t.includes(command), `工具卡片应带命令原文 ${command}`);
    await expectText(card.getByTestId(ids.messages.toolResult), (t) => t.includes(resultText), `工具卡片应显示结果 ${resultText}`);
  });
});

// ---------- 回复中追加消息 ----------

test('回复中追加消息 / 中途插话', async () => {
  const script = recording('midturn');
  const replyTexts = assistantBlocks(script, 'text').map((b) => norm(String(b.text)));
  expect(replyTexts.length).toBe(1);
  expect(results(script).length).toBe(1);
  await chat([script], async ({ rpcs, w }) => {
    await newChat(w);
    await send(w, userInputText(script, 0));
    // 回复进行中：前台的 Bash 已经显示（回放停在录制里第二条用户消息之前），这时还能发
    await visible(w.getByTestId(ids.messages.toolCall));
    await visible(w.getByTestId(ids.composer.stop));
    await send(w, userInputText(script, 1));

    await expect.poll(() => rpcs('session.send').length, { timeout: UI_WAIT_MS }).toBe(2);
    const [first, second] = rpcs('session.send');
    expect(second!.params.sid).toBe(first!.params.sid);
    expect(messageText(second!.params.message)).toBe(userInputText(script, 1));

    // 两条用户消息、一段回复、一次结束；结束后不再显示"运行中"，停止按钮消失
    await waitTurnEnd(w);
    await expect.poll(() => w.getByTestId(ids.messages.user).count(), { timeout: UI_WAIT_MS }).toBe(2);
    const shown = (await w.getByTestId(ids.messages.assistant).allTextContents()).map(norm);
    expect(shown).toEqual(replyTexts);
    expect(await w.getByTestId(ids.messages.turnCost).count()).toBe(1);
    await hidden(w.getByTestId(ids.composer.running));
    expect(await w.getByTestId(ids.composer.stop).isVisible()).toBe(false);
  });
});
