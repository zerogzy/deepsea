// 场景测试（界面层）：desktop-client「断线重连和补发」（p1c design.md 决策 5、14，tasks 10.6）。
// 只测界面上才看得到的：连接状态的显示（"连接断开，正在重连""已连接""VM 离线"）、恢复后回复只显示一次、
// "没连上"的提示和输入框里的消息。补发去重和没连上时不发出会话请求在 chat-connection.int.test.ts。
// 这三个用例都要断开连接或让中转端下线，各自启动后端和应用（chatScenario），不用共用的应用。
//
// 造数据：
// - 断开应用和网关之间的连接：be.appLink.blackhole() 再 dropAll()。只 blackhole 时两端都收不到关闭，
//   要等心跳超时（30 秒）才发现；dropAll 让应用立刻收到断开，blackhole 让它的重连挂住，
//   于是"连接断开，正在重连"会一直显示到恢复。恢复用 restore() 再 dropAll()：断开期间挂住的重连握手被关掉，
//   应用按退避立即重连；
// - 「回复中断线后恢复」用录制 bash，在工具结果那一行之前注入延迟（依据见用例里的注释），
//   让工具结果、回复文本和 result 都在断开期间吐出，恢复后要靠补发才能显示；
// - 「VM 离线」用 be.agentOffline()；
// - 「没连上时发消息」先新建对话，再断开，然后发消息；恢复后再点一次发送，等回复显示出来，
//   断言中转端只收到这一次 session.send（断开时那次没有发出，也没有被留着补发）。
import { expect, test } from 'vitest';
import {
  assistantBlocks,
  chatScenario,
  CONNECTION_STATE_TEXT,
  expectConnectionState,
  expectText,
  expectToast,
  findEmitted,
  ids,
  isResult,
  messageText,
  newChat,
  norm,
  recording,
  results,
  send,
  UI_WAIT_MS,
  userInputText,
  visible,
  waitEmitted,
  waitRpc,
  waitTurnEnd,
} from './chat-helpers.ts';

// 耗时接近 10 秒预算（本机约 9.7 秒）：自己启动后端和应用、登录，加上注入的 1.5 秒延迟、应用按自己的退避重连，
// 再等这一轮按 3 秒安静期结束（"每样只显示一次"要在这一轮的输出全部到达之后断言）。
test('断线重连和补发 / 回复中断线后恢复', async () => {
  // 故障依据：录制 bash 里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（录制里约 90 毫秒），
  // 这里只把这段时间拉长到 1.5 秒，内容不变，好让测试在回复进行中（看到工具调用之后）断开连接。
  const script = recording('bash', (s) => [{ kind: 'delay', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, ms: 1_500 }]);
  const [toolUse] = assistantBlocks(script, 'tool_use');
  const texts = assistantBlocks(script, 'text');
  expect(toolUse).toBeDefined();
  expect(texts.length).toBe(1);
  const replyText = String(texts[0]!.text);
  await chatScenario([script], async ({ be, replay, w }) => {
    await newChat(w);
    await send(w, userInputText(script));
    // 回复进行中：工具调用已经显示，工具结果还没吐出
    await visible(w.getByTestId(ids.messages.toolCall));
    expect(findEmitted(replay, (o) => o.type === 'user' && JSON.stringify(o).includes('"tool_result"'))).toBeUndefined();

    be.appLink.blackhole();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);
    // 这一轮剩下的事件都在断开期间吐出
    await waitEmitted(replay, isResult, ' result');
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
  const reply = String(results(script)[0]!.obj.result);
  await chatScenario([script], async ({ be, rpcs, w }) => {
    await newChat(w);
    be.appLink.blackhole();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.reconnecting);

    const text = userInputText(script);
    await send(w, text);
    await expectToast(w, '没连上', '应提示没连上');
    expect(await w.getByTestId(ids.composer.input).inputValue()).toBe(text);

    // 恢复后消息还在输入框里，再点发送才发出：中转端只收到这一次 session.send
    // （没连上时那次若被留着补发，会多出一条；回放也只接受一条用户输入）
    be.appLink.restore();
    be.appLink.dropAll();
    await expectConnectionState(w, CONNECTION_STATE_TEXT.connected);
    expect(await w.getByTestId(ids.composer.input).inputValue()).toBe(text);
    await w.getByTestId(ids.composer.send).click({ timeout: UI_WAIT_MS });
    await waitRpc(rpcs, 'session.send');
    await expectText(w.getByTestId(ids.messages.assistant), (t) => norm(t) === reply, `回复区应出现"${reply}"`);
    expect(rpcs('session.send').length).toBe(1);
    expect(messageText(rpcs('session.send')[0]!.params.message)).toBe(text);
  });
});
