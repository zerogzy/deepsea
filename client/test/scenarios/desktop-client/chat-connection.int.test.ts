// 场景测试（桥接集成层）：desktop-client「断线重连和补发」（p1c design.md 决策 5、14，tasks 10.6）。
// 连接状态的显示（"连接断开，正在重连""VM 离线"）、"没连上"的提示和输入框在 chat-connection.ui.test.ts。
//
// 造数据：
// - 桥接用的 DeepSeaClient 经 appLink 代理连网关（chat-bridge.ts）。断开：be.appLink.blackhole() 再 dropAll()，
//   dropAll 让客户端立刻发现断开，blackhole 让它的重连挂住；恢复：restore() 再 dropAll()，挂住的重连握手被关掉，
//   客户端按退避（50～200 毫秒）立即重连；
// - 「回复中断线后恢复」用录制 bash，在工具结果那一行之前注入延迟（依据见用例里的注释），让工具结果、回复文本和
//   result 都在断开期间吐出，恢复后要靠补发才能收到；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, evType, FAST_QUIET_MS, textOf } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, findEmitted, isResult, recording, waitEmitted } from './chat-recording.ts';

const env = bridgeEnv();

/** 注入的延迟：远长于"看到工具调用 → 断开"之间的几毫秒。 */
const DISCONNECT_DELAY_MS = 500;

async function waitStatus(from: number, type: string, what: string): Promise<void> {
  await expect.poll(() => (env.statuses.slice(from).some((s) => s.type === type) ? 'ok' : `连接还没有${what}`), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
}

test('断线重连和补发 / 回复中断线后恢复', async () => {
  // 故障依据：录制 bash 里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（录制里约 90 毫秒），
  // 这里只把这段时间拉长到 DISCONNECT_DELAY_MS，内容不变，好让测试在回复进行中断开连接。
  const script = recording('bash', (s) => [{ kind: 'delay', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, ms: DISCONNECT_DELAY_MS }]);
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse).toBeDefined();
  const replyText = assistantBlocks(script, 'text').map((b) => String(b.text)).join('');
  expect(replyText).not.toBe('');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  await c.run();
  // 回复进行中：工具调用已经收到，工具结果还没吐出
  await c.waitEv((ev) => ev.type === 'tool' && ev.id === toolUse!.id, ' tool');
  expect(findEmitted(c.replay, isResult)).toBeUndefined();

  const from = env.statuses.length;
  c.be.appLink.blackhole();
  c.be.appLink.dropAll();
  await waitStatus(from, 'disconnected', '断开');
  // 这一轮剩下的事件都在断开期间吐出，桥接还没收到
  await waitEmitted(c.replay, isResult, ' result', BRIDGE_WAIT_MS);
  expect(c.evs().filter(evType('tool_result'))).toEqual([]);
  expect(c.evs().filter(evType('result'))).toEqual([]);

  c.be.appLink.restore();
  c.be.appLink.dropAll();
  await waitStatus(from, 'connected', '重新连上');

  // 断开期间的事件补上了，而且每样只有一次
  await c.waitEv(evType('end'), ' end');
  const evs = c.evs();
  expect(evs.filter(evType('tool')).length).toBe(1);
  expect(evs.filter(evType('tool_result')).length).toBe(1);
  expect(evs.filter(evType('result')).length).toBe(1);
  expect(evs.filter(evType('end')).length).toBe(1);
  expect(textOf(evs)).toBe(replyText);
  // 来自会话事件的输出按序号严格递增：没有重复的事件
  const seqs = c.out.filter((o) => o.sessionId === c.conv && o.seq !== undefined).map((o) => o.seq!);
  for (let i = 1; i < seqs.length; i++) expect(seqs[i]!, `第 ${i} 条输出的序号`).toBeGreaterThanOrEqual(seqs[i - 1]!);
  const perSeq = new Map<number, string[]>();
  for (const o of c.out) if (o.seq !== undefined) perSeq.set(o.seq, [...(perSeq.get(o.seq) ?? []), JSON.stringify(o.ev)]);
  for (const [seq, list] of perSeq) expect(new Set(list).size, `序号 ${seq} 的输出有重复`).toBe(list.length);
  expectReplayClean(c.replay);
});

test('断线重连和补发 / 没连上时发消息', async () => {
  const script = recording('single');
  const c = env.begin([script], { quietMs: FAST_QUIET_MS });
  const from = env.statuses.length;
  c.be.appLink.blackhole();
  c.be.appLink.dropAll();
  await waitStatus(from, 'disconnected', '断开');
  expect(c.client.connected).toBe(false);

  // 没连上时发消息：失败交给调用方（界面据此提示没连上、把消息留在输入框里）
  const err = await c.run().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Error);

  // 恢复后也不补发这条消息：连上之后用同一个连接发一个 RPC，它之前中转端没有收到会话相关的请求
  c.be.appLink.restore();
  c.be.appLink.dropAll();
  await c.client.waitConnected(BRIDGE_WAIT_MS);
  await c.client.call('session.list', {});
  expect(c.rpcs('session.send')).toEqual([]);
  expect(c.rpcs('session.open')).toEqual([]);
  expect(c.replay.seq.spawns).toEqual([]);
});
