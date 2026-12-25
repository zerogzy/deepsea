// 场景测试（桥接集成层）：desktop-client「删除对话」「分叉」（p1c design.md 决策 5「指令映射」「退出不停会话」、决策 14，tasks 11.1）。
// 删除的确认框、本机记录文件和 VM 上的会话记录、"从这里分叉"的按钮和显示在 resume-conversations.ui.test.ts；
// 这里测发给中转端的参数：删除发 session.close（会话不存在时不报错），分叉的 session.open 带 resume 和 forkAt。
//
// 造数据：
// - 中转端查会话记录（findConversation、findMessage）用假实现，总是找得到：宿主机上的中转端没有 claude 的会话记录，
//   默认实现会去读真实的 ~/.claude；这里测的是桥接发出的参数，不是中转端的查找；
// - 分叉用录制 fork-1（两轮）、fork-2（从 fork-1 第一轮的回复分叉再发一轮），回放按启动顺序取；
// - closeTimeoutMs 缩短到 1 秒：session.close 等 claude 退出的上限，回放在 stdin 结束后立即退出，用不满；
// - 安静期用 FAST_QUIET_MS（只为提速，见 chat-bridge.ts）。
import { expect, test } from 'vitest';
import { BRIDGE_WAIT_MS, bridgeEnv, caseSid, evType, FAST_QUIET_MS, textOf } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, outs, recording, results, userInputText } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';
import { resumeApi, sessionInfo, waitSessionState } from './resume-bridge.ts';

const env = bridgeEnv({ backend: { findConversation: async () => true, findMessage: async () => true, closeTimeoutMs: 1_000 } });

// ---------- 删除对话 ----------

test('删除对话 / 删除一个对话：会话还在中转端时发 session.close，之后忘掉这个对话', async () => {
  const c = env.begin([recording('single')], { quietMs: FAST_QUIET_MS });
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const sid = await caseSid(c);
  expect(c.bridge.sessionOf(c.conv)?.sid).toBe(sid);
  const other = await c.other();
  expect((await sessionInfo(other, sid))?.state).toBe('idle');

  await resumeApi(c.bridge).close(c.conv);

  expect(c.rpcs('session.close').map((r) => r.params)).toEqual([{ sid }]);
  expect(c.rpcs('session.interrupt')).toEqual([]);
  expect(c.bridge.sessionOf(c.conv)).toBeNull();
  await waitSessionState(other, sid, 'gone');
  expectReplayClean(c.replay);
});

test('删除对话 / 删除一个对话：会话已不在中转端时跳过，不报错', async () => {
  const c = env.begin([recording('single')], { quietMs: FAST_QUIET_MS });
  const api = resumeApi(c.bridge);
  // 本机记着的 sid 中转端从来没有
  await expect(api.close(`${c.conv}-never`, 'deepsea-test-no-such-sid')).resolves.toBeUndefined();
  expect(c.bridge.sessionOf(`${c.conv}-never`)).toBeNull();

  // 桥接记着 sid，但会话已经结束（claude 退出）
  await c.run();
  await c.waitEv(evType('end'), ' end');
  const sid = await caseSid(c);
  for (const s of c.replay.seq.spawns) s.proc.kill();
  await waitSessionState(await c.other(), sid, 'gone');
  const before = c.out.length;
  await expect(api.close(c.conv)).resolves.toBeUndefined();
  expect(c.bridge.sessionOf(c.conv)).toBeNull();
  expect(c.out.length).toBe(before);
  // 发出的 session.close 只针对这两个会话
  for (const r of c.rpcs('session.close')) expect(['deepsea-test-no-such-sid', sid]).toContain(r.params.sid);
  expect(c.rpcs('session.interrupt')).toEqual([]);
});

// ---------- 分叉 ----------

test('分叉 / 从一条回复分叉：session.open 带 resume 为原对话的 ID、forkAt 为第一轮回复的 uuid，原对话不受影响', async () => {
  const f1 = recording('fork-1');
  const f2 = recording('fork-2');
  // 录制形态：fork-1 两轮；fork-2 就是从 fork-1 第一轮回复（第一条 assistant）分出来的
  expect(results(f1).length).toBe(2);
  const at = String(outs(f1).find((l) => l.obj.type === 'assistant')!.obj.uuid);
  expect(f2.args).toContain(`--resume-session-at=${at}`);
  expect(f2.args).toContain('--fork-session');
  const forkReply = assistantBlocks(f2, 'text')
    .map((b) => String(b.text))
    .join('');
  expect(forkReply).not.toBe('');

  const c = env.begin([f1, f2], { quietMs: FAST_QUIET_MS });
  const first = await c.run();
  await c.waitEv(evType('end'), ' end');
  await c.run({ prompt: userInputText(f1, 1) });
  await c.waitEv(evType('end'), ' 第二轮的 end', 2);
  const origEvs = c.evs();
  expect(origEvs.filter(evType('result')).length).toBe(2);

  const forkConv = `${c.conv}-fork`;
  const forked = await c.bridge.run({
    sessionId: forkConv,
    prompt: userInputText(f2),
    cwd: c.be.sandbox.home,
    perm: 'manual',
    plan: false,
    fork: { from: first.claudeSessionId, at },
  });
  expect(forked.opened).toBe(true);
  expect(forked.sid).not.toBe(first.sid);

  const opens = c.rpcs('session.open');
  expect(opens.length).toBe(2);
  expect(opens[1]!.params).toMatchObject({ resume: first.claudeSessionId, forkAt: at, cwd: c.be.sandbox.home });
  // 中转端以分叉的方式启动 claude
  const forkArgs = c.replay.seq.spawns[1]!.proc.args;
  expect(forkArgs).toContain(`--resume-session-at=${at}`);
  expect(forkArgs).toContain('--fork-session');

  // 新对话的回复
  const forkEvs = (): Json[] => c.out.filter((o) => o.sessionId === forkConv).map((o) => o.ev as Json);
  await expect.poll(() => (forkEvs().some(evType('end')) ? 'ok' : '分叉的对话还没有 end'), { timeout: BRIDGE_WAIT_MS, interval: 10 }).toBe('ok');
  expect(textOf(forkEvs())).toBe(forkReply);
  const send = c.rpcs('session.send').at(-1)!.params;
  expect(send.sid).toBe(forked.sid);

  // 原对话不受影响：没有新的输出，会话还是原来的，没有被中断或关闭
  expect(c.evs()).toEqual(origEvs);
  expect(c.bridge.sessionOf(c.conv)?.sid).toBe(first.sid);
  expect((await sessionInfo(await c.other(), first.sid))?.state).toBe('idle');
  expect(c.rpcs('session.interrupt')).toEqual([]);
  expect(c.rpcs('session.close')).toEqual([]);
  expectReplayClean(c.replay);
});
