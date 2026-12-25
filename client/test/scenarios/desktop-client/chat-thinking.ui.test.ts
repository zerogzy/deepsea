// 场景测试（界面层）：desktop-client「显示思考摘要」（p1c design.md 决策 5、14，tasks 10.6）。
// 思考 ev 的翻译和顺序在 chat-basic.int.test.ts；这里测思考块渲染、能展开，以及思考文字不进本机的对话记录。
//
// 造数据：
// - 用例自己的后端和应用（chatScenario），不用共用的应用：要关掉应用让对话记录落盘，再扫数据目录；
// - claude 用回放 thinking（先思考再回复）；发的消息照录制里的用户输入原文，思考文字和回复从录制里读；
// - 「不写进对话记录」：关掉应用后扫数据目录的所有文件，找不到思考文字里的任何一段；
//   同时找得到用户消息原文，证明对话记录确实写了、而且是能搜到的形式。
import { expect, test } from 'vitest';
import { assistantBlocks, chatScenario, expectText, filesContaining, ids, newChat, norm, recording, send, userInputText, visible, waitTurnEnd } from './chat-helpers.ts';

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
  await chatScenario([script], async ({ deepsea, w, closeApp }) => {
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
    expect(filesContaining(deepsea.userData, promptPiece!).length).toBeGreaterThan(0);
    for (const piece of pieces) expect(filesContaining(deepsea.userData, piece), `数据目录里不应有思考文字"${piece}"`).toEqual([]);
  });
});
