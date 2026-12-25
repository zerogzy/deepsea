// 场景测试（集成层）：desktop-client「每次连接换新的票据」"断线后重连"（p2-manager design.md 决策 16、17，tasks.md 18.4）。
//
// 组装：ConnectionManager（connection-helpers.ts：内存里的 AuthStore、记下调用的 account-api）用子账号登录测试管理端，
// 它的客户端交给 SessionBridge（同 chat-bridge.ts 的做法：new SessionBridge({ emit })，emit 收进数组）。应用到管理端经
// be.appLink（握手和 /client/api/* 都走它）。
//
// 造数据：
// - 断开：be.appLink.blackhole() 再 dropAll()：dropAll 让客户端立刻发现断开，blackhole 让之后的换票据请求和握手都挂住；
//   恢复：restore() 再 dropAll()，挂住的请求被关掉（按网络不通处理），client-core 按退避立即重连；
// - 回复中断线（同 chat-connection.int.test.ts「回复中断线后恢复」）：录制 bash，在工具结果那一行之前注入延迟。故障依据：
//   录制里 tool_use 到 tool_result 之间是真实 claude 执行命令的时间（约 90 毫秒），这里只把它拉长，内容不变，好让测试在
//   回复进行中断开，工具结果、回复文本和 result 都在断开期间吐出，恢复后要靠补发才能收到；
// - "恢复后又调用了一次 ticket"：数恢复（restore）之后才发出的 POST /client/api/ticket；断开期间发出、挂住的那次不算
//   （它在恢复时被关掉，失败）；
// - "用新票据握手成功"：票据只能用一次（design.md「票据」：握手时先从表里删掉），恢复后换到的那张票据，测试再拿去握手
//   回 401，说明应用已经用它握过手；同时管理端日志里多了一条 client_connected。
import { afterEach, expect, test } from 'vitest';
import { SessionBridge } from '../../../src/main/session-bridge.ts';
import type { BridgeOutput } from '../../../src/main/session-bridge.ts';
import { startUiBackend } from '../../ui-kit/backend.ts';
import type { UiBackend } from '../../ui-kit/backend.ts';
import { evType, FAST_QUIET_MS, textOf } from './chat-bridge.ts';
import { assistantBlocks, expectReplayClean, findEmitted, isResult, recording, trackedReplay, userInputText, waitEmitted } from './chat-recording.ts';
import type { Json } from './chat-recording.ts';
import { CONNECTION_WAIT_MS, connectionApp, logCount, until } from './connection-helpers.ts';
import type { ConnectionApp } from './connection-helpers.ts';

/** 注入的延迟：远长于"看到工具调用 → 断开"之间的几毫秒。 */
const DISCONNECT_DELAY_MS = 500;
/** 本用例的期限：起后端和登录（约 1 秒）、一轮回复、断开和恢复各等一次状态变化。 */
const TEST_TIMEOUT_MS = 15_000;

let be: UiBackend | undefined;
let app: ConnectionApp | undefined;
let bridge: SessionBridge | undefined;
afterEach(async () => {
  bridge?.setClient(null);
  bridge = undefined;
  await app?.close().catch(() => {});
  app = undefined;
  await be?.close();
  be = undefined;
});

test('每次连接换新的票据 / 断线后重连：恢复后又调用了一次 POST /client/api/ticket，用新票据握手成功；断开期间的事件补上，没有重复', { timeout: TEST_TIMEOUT_MS }, async () => {
  const script = recording('bash', (s) => [{ kind: 'delay', beforeLine: s.lines.find((l) => l.dir === 'out' && l.line.includes('"tool_result"'))!.fileLine, ms: DISCONNECT_DELAY_MS }]);
  const [toolUse] = assistantBlocks(script, 'tool_use');
  expect(toolUse).toBeDefined();
  const replyText = assistantBlocks(script, 'text').map((b) => String(b.text)).join('');
  expect(replyText).not.toBe('');
  const replay = trackedReplay([script]);
  be = await startUiBackend({ claude: replay.seq });
  const backend = be;

  app = connectionApp(backend);
  await app.login();
  const a = app;
  // 登录后第一次连接用的是换来的票据
  expect(a.api.tickets.length).toBeGreaterThanOrEqual(1);
  expect(a.api.tickets.at(-1)!.result).toMatchObject({ ok: true, vm: { name: 'vm-a' } });

  const out: Array<BridgeOutput & { at: number }> = [];
  const b = new SessionBridge({ emit: (o) => out.push({ ...o, at: Date.now() }), quietMs: FAST_QUIET_MS });
  bridge = b;
  b.setClient(a.m.client);
  a.m.on('client', (c) => b.setClient(c));
  const conv = 'deepsea-test-conv-ticket-reconnect';
  const evs = (): Json[] => out.filter((o) => o.sessionId === conv).map((o) => o.ev as Json);

  await b.run({ sessionId: conv, prompt: userInputText(script), cwd: backend.sandbox.home, perm: 'manual', plan: false });
  // 回复进行中：工具调用已经收到，工具结果还没吐出
  await until(() => evs().some((ev) => ev.type === 'tool' && ev.id === toolUse!.id), '桥接发出 tool');
  expect(findEmitted(replay, isResult)).toBeUndefined();

  const connectedBefore = logCount(backend, 'client_connected');
  const viewsBefore = a.views.length;
  backend.appLink.blackhole();
  backend.appLink.dropAll();
  await until(() => a.views.slice(viewsBefore).some((v) => v.state !== 'connected'), '界面显示断开');
  // 这一轮剩下的事件都在断开期间吐出，桥接还没收到
  await waitEmitted(replay, isResult, ' result', CONNECTION_WAIT_MS);
  expect(evs().filter(evType('tool_result'))).toEqual([]);
  expect(evs().filter(evType('result'))).toEqual([]);

  const restoredAt = Date.now();
  const restoredView = a.views.length;
  backend.appLink.restore();
  backend.appLink.dropAll();
  await until(() => a.views.slice(restoredView).some((v) => v.phase === 'main' && v.state === 'connected'), '恢复后重新连上');

  // 恢复之后正好发了一次换票据，用的是保存的记住登录的凭据，换到了票据
  const after = a.api.tickets.filter((t) => t.at >= restoredAt);
  expect(after).toHaveLength(1);
  expect(after[0]!.refreshToken).toBe(a.store.saved[0]!.refreshToken);
  const fresh = after[0]!.result;
  expect(fresh).toMatchObject({ ok: true, vm: { name: 'vm-a' } });
  const ticket = (fresh as { ticket: string }).ticket;
  expect(ticket).toMatch(/^deepsea_tk_/);
  // 用新票据握手成功：管理端多了一条 client_connected；这张票据已经被用掉，测试再拿去握手回 401
  expect(logCount(backend, 'client_connected')).toBe(connectedBefore + 1);
  const reuse = await backend.manager.connectClient(ticket);
  expect(reuse.ok ? 'connected' : reuse.status).toBe(401);

  // 断开期间的事件补上了，而且每样只有一次
  await until(() => evs().some(evType('end')), '桥接发出 end');
  const all = evs();
  expect(all.filter(evType('tool')).length).toBe(1);
  expect(all.filter(evType('tool_result')).length).toBe(1);
  expect(all.filter(evType('result')).length).toBe(1);
  expect(all.filter(evType('end')).length).toBe(1);
  expect(textOf(all)).toBe(replyText);
  const perSeq = new Map<number, string[]>();
  for (const o of out) if (o.seq !== undefined) perSeq.set(o.seq, [...(perSeq.get(o.seq) ?? []), JSON.stringify(o.ev)]);
  for (const [seq, list] of perSeq) expect(new Set(list).size, `序号 ${seq} 的输出有重复`).toBe(list.length);
  expectReplayClean(replay);
});
