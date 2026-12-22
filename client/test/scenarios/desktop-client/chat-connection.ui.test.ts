// 场景测试：desktop-client「断线重连和补发」（p1c design.md 决策 5、14，tasks 10.2）。
//
// 造数据：
// - 断开应用和网关之间的连接：be.appLink.blackhole() 再 dropAll()。只 blackhole 时两端都收不到关闭，
//   要等心跳超时（30 秒）才发现，放不进 60 秒的用例；dropAll 让应用立刻收到断开，blackhole 让它的重连挂住，
//   于是"连接断开，正在重连"会一直显示到恢复。恢复用 restore() 再 dropAll()：断开期间挂住的重连握手被关掉，
//   应用按退避立即重连；
// - 「回复中断线后恢复」用录制 bash，在工具结果那一行之前注入 4 秒延迟（依据见用例里的注释），
//   让工具结果、回复文本和 result 都在断开期间吐出，恢复后要靠补发才能显示；
// - 「VM 离线」用 be.agentOffline()；
// - 「没连上时发消息」先新建对话，再断开，然后发消息。
import { expect, test } from 'vitest';
import {
  assistantBlocks,
  chatScenario,
  CONNECTION_STATE_TEXT,
  expectConnectionState,
  expectText,
  findEmitted,
  ids,
  newChat,
  norm,
  recording,
  rpcs,
  send,
  SETTLE_MS,
  userInputText,
  visible,
  waitEmitted,
  waitTurnEnd,
} from './chat-helpers.ts';

test('断线重连和补发 / 回复中断线后恢复', async () => {
  // 故障依据：录制 bash 里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（录制里约 90 毫秒），
  // 这里只把这段时间拉长到 4 秒，内容不变，好让测试在回复进行中断开连接。
  const script = recording('bash', (s) => [{ kind: 'delay', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, ms: 4_000 }]);
  const [toolUse] = assistantBlocks(script, 'tool_use');
  const texts = assistantBlocks(script, 'text');
  expect(toolUse).toBeDefined();
  expect(texts.length).toBe(1);
  const replyText = String(texts[0]!.text);
  await chatScenario([script], async ({ be, replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    // 回复进行中：工具调用已经显示，工具结果还没到
    await visible(w.getByTestId(ids.messages.toolCall));
    expect(findEmitted(replay, (o) => o.type === 'result')).toBeUndefined();

    be.appLink.blackhole();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);
    // 这一轮剩下的事件都在断开期间吐出
    await waitEmitted(replay, (o) => o.type === 'result', ' result');
    await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);

    be.appLink.restore();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
    expect(norm((await w.getByTestId(ids.main.connectionStatus).first().textContent()) ?? '')).not.toContain(CONNECTION_STATE_TEXT.reconnecting);

    // 断开期间的事件补上了，而且每样只显示一次
    await waitTurnEnd(w);
    await expectText(w.getByTestId(ids.messages.assistant), (t) => norm(t) === norm(replyText), `回复文本应为录制里的"${replyText}"`);
    expect(await w.getByTestId(ids.messages.user).count()).toBe(1);
    expect(await w.getByTestId(ids.messages.toolCall).count()).toBe(1);
    expect(await w.getByTestId(ids.messages.toolResult).count()).toBe(1);
    expect(await w.getByTestId(ids.messages.assistant).count()).toBe(texts.length);
    expect(await w.getByTestId(ids.messages.turnCost).count()).toBe(1);
    const shown = (await w.getByTestId(ids.messages.assistant).allTextContents()).map(norm);
    expect(shown).toEqual([norm(replyText)]);
  });
});

test('断线重连和补发 / VM 离线', async () => {
  await chatScenario([recording('single')], async ({ be, w }) => {
    await be.agentOffline();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.agent_offline);
  });
});

test('断线重连和补发 / 没连上时发消息', async () => {
  const script = recording('single');
  await chatScenario([script], async ({ be, w }) => {
    await newChat(w);
    be.appLink.blackhole();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);

    const text = userInputText(script);
    await send(w, text);
    await expectText(w.getByTestId(ids.main.toast), (t) => t.includes('没连上'), '应提示没连上');
    expect(await w.getByTestId(ids.composer.input).inputValue()).toBe(text);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    expect(rpcs(be, 'session.send')).toEqual([]);
    expect(await w.getByTestId(ids.composer.input).inputValue()).toBe(text);
  });
});
