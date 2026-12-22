// 场景测试：desktop-client「新建对话」「流式显示回复」「显示思考摘要」「回复中追加消息」（p1c design.md 决策 5、14，tasks 10.2）。
//
// 造数据：
// - claude 用回放：single（回复 pong）、bash（调用 Bash）、thinking（先思考再回复）、midturn（前台等 8 秒时追加一条）；
//   发的消息照录制里的用户输入原文；回复文本、工具参数、花费、思考文字都从录制里读；
// - 中转端收到的参数看 be.gateway.rpcs；
// - 新建对话的工作目录 D 用沙箱里建好的目录（测试里中转端跑在宿主机上，VM 上的绝对路径就是宿主机的绝对路径）；
// - 「思考摘要」的"不写进对话记录"：关掉应用（让记录落盘）后扫数据目录的所有文件，找不到思考文字里的任何一段；
//   同时找得到用户消息原文，证明对话记录确实写了、而且是能搜到的形式。
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import {
  assistantBlocks,
  ATTRS,
  byAttr,
  chatScenario,
  costText,
  expectText,
  filesContaining,
  hidden,
  ids,
  messageText,
  newChat,
  norm,
  outs,
  recording,
  results,
  rpcs,
  send,
  userInputText,
  visible,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';

// ---------- 新建对话 ----------

test('新建对话 / 选好设置后发第一条消息', async () => {
  const script = recording('single');
  await chatScenario([script], async ({ be, w }) => {
    const d = path.join(be.sandbox.home, 'moor-work');
    mkdirSync(d, { recursive: true });
    await newChat(w, { cwd: d, model: 'haiku', effort: 'low', permissionMode: 'default' });
    const text = userInputText(script);
    await send(w, text);

    const open = await waitRpc(be, 'session.open');
    expect(open.cwd).toBe(d);
    expect(open.model).toBe('haiku');
    expect(open.effort).toBe('low');
    expect(open.permissionMode).toBe('default');
    const sendParams = await waitRpc(be, 'session.send');
    const methods = rpcs(be).map((r) => r.method);
    expect(methods.indexOf('session.send')).toBeGreaterThan(methods.indexOf('session.open'));
    expect(messageText(sendParams.message)).toBe(text);
  });
});

test('新建对话 / 打开计划模式', async () => {
  const script = recording('single');
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w, { permissionMode: 'auto', planMode: true });
    await send(w, userInputText(script));
    const open = await waitRpc(be, 'session.open');
    expect(open.permissionMode).toBe('plan');
  });
});

// ---------- 流式显示回复 ----------

test('流式显示回复 / 单轮回复', async () => {
  const script = recording('single');
  const [result] = results(script);
  const reply = String(result!.obj.result);
  expect(reply).toBe('pong');
  await chatScenario([script], async ({ w }) => {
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
  });
});

test('流式显示回复 / 工具调用', async () => {
  const script = recording('bash');
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse?.name).toBe('Bash');
  const command = String(toolUse!.input.command);
  const toolResult = outs(script)
    .flatMap((l) => (l.obj.type === 'user' && Array.isArray(l.obj.message?.content) ? (l.obj.message.content as Array<Record<string, unknown>>) : []))
    .find((b) => b.type === 'tool_result' && b.tool_use_id === toolUse!.id);
  expect(typeof toolResult?.content).toBe('string');
  const resultText = String(toolResult!.content);
  await chatScenario([script], async ({ w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    const card = byAttr(w, ids.messages.toolCall, ATTRS.tool, 'Bash');
    await visible(card);
    await expectText(card.getByTestId(ids.messages.toolInput), (t) => t.includes(command), `工具卡片应带命令原文 ${command}`);
    await expectText(card.getByTestId(ids.messages.toolResult), (t) => t.includes(resultText), `工具卡片应显示结果 ${resultText}`);
  });
});

// ---------- 显示思考摘要 ----------

test('显示思考摘要 / 思考摘要', async () => {
  const script = recording('thinking');
  const thinking = assistantBlocks(script, 'thinking').map((b) => String(b.thinking)).filter((t) => t.trim() !== '');
  expect(thinking.length).toBe(1);
  const thinkingText = thinking[0]!;
  const [replyBlock] = assistantBlocks(script, 'text');
  const reply = String(replyBlock!.text);
  const prompt = userInputText(script);
  // 思考文字里的每一段（只含字母、数字、空格和 , . 的连续片段）：落盘时不论怎么转义都还能原样搜到
  const pieces = thinkingText.match(/[A-Za-z0-9 ,.]{24,}/g) ?? [];
  expect(pieces.length).toBeGreaterThan(0);
  const promptPiece = (prompt.match(/[A-Za-z0-9 ,.]{24,}/g) ?? [])[0];
  expect(promptPiece).toBeDefined();
  await chatScenario([script], async ({ moor, w, closeApp }) => {
    await newChat(w);
    await send(w, prompt);
    const block = w.getByTestId(ids.messages.thinking);
    await visible(block);
    await expectText(w.getByTestId(ids.messages.assistant), (t) => norm(t).includes(reply), `回复区应出现"${reply}"`);
    // 思考块在回复文本之前
    const tBox = await block.first().boundingBox();
    const aBox = await w.getByTestId(ids.messages.assistant).first().boundingBox();
    expect(tBox).not.toBeNull();
    expect(aBox).not.toBeNull();
    expect(tBox!.y).toBeLessThan(aBox!.y);
    // 展开后是录制里的思考文字
    await block.first().getByTestId(ids.messages.thinkingToggle).click({ timeout: 15_000 });
    await expectText(block.first().getByTestId(ids.messages.thinkingBody), (t) => norm(t).includes(norm(thinkingText)), '思考块的内容应是录制里的思考文字');
    await waitTurnEnd(w);

    await closeApp();
    // 对话记录确实写了（找得到用户消息原文）
    expect(filesContaining(moor.userData, promptPiece!).length).toBeGreaterThan(0);
    for (const piece of pieces) expect(filesContaining(moor.userData, piece), `数据目录里不应有思考文字"${piece}"`).toEqual([]);
  });
});

// ---------- 回复中追加消息 ----------

test('回复中追加消息 / 中途插话', async () => {
  const script = recording('midturn');
  const replyTexts = assistantBlocks(script, 'text').map((b) => norm(String(b.text)));
  expect(replyTexts.length).toBe(1);
  expect(results(script).length).toBe(1);
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w);
    await send(w, userInputText(script, 0));
    // 回复进行中：前台的 Bash 已经显示（回放停在录制里第二条用户消息之前）
    await visible(w.getByTestId(ids.messages.toolCall));
    await visible(w.getByTestId(ids.composer.stop));
    await send(w, userInputText(script, 1));

    await expect.poll(() => rpcs(be, 'session.send').length, { timeout: 15_000 }).toBe(2);
    const [first, second] = rpcs(be, 'session.send');
    expect(second!.params.sid).toBe(first!.params.sid);
    expect(messageText(second!.params.message)).toBe(userInputText(script, 1));

    await waitTurnEnd(w);
    await expect.poll(() => w.getByTestId(ids.messages.user).count(), { timeout: 15_000 }).toBe(2);
    const shown = (await w.getByTestId(ids.messages.assistant).allTextContents()).map(norm);
    expect(shown).toEqual(replyTexts);
    expect(await w.getByTestId(ids.messages.turnCost).count()).toBe(1);
    await hidden(w.getByTestId(ids.composer.running));
    expect(await w.getByTestId(ids.composer.stop).isVisible()).toBe(false);
  });
});
