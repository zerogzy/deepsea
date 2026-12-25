// 命令行客户端对管理端停止重连的处理（p2-manager design.md 决策 16；review.md 第 114 条）：client-core 在握手回 409、
// 被以 4001 断开时停止重连，chat 不能停在"断线，重连中"等下去，要提示并以 1 退出。
// 假管理端是 test-kit 的 startFakeClientEntry（真实 WSS、测试 CA），由测试决定握手回什么、什么时候以什么关闭码断开。
import { afterEach, expect, test } from 'vitest';
import { startFakeClientEntry } from '../../test-kit/src/index.ts';
import type { FakeClientEntry } from '../../test-kit/src/index.ts';
import { Cleanups, cliEnv, runCli, waitUntil, writeCaFile } from './scenarios/cli-client/helpers.ts';

const FAKE_TOKEN = 'deepsea-fake-cli-token-0000000000000000';

const cleanups = new Cleanups();
afterEach(() => cleanups.run());

/** 已有的空闲会话 s1（形状同 fake-agent.ts 的 attach）：chat --session s1 列出、订阅后就进入等输入的状态。 */
const S1 = { sid: 's1', state: 'idle', lastSeq: 0, claudeSessionId: '00000000-0000-4000-8000-000000000001', pending: 0, cwd: '/home/deepsea-test', model: null, effort: null, permissionMode: 'auto', backgroundTasks: 0 };

async function entry(): Promise<FakeClientEntry> {
  const e = await startFakeClientEntry({
    onRpc: (method) => (method === 'session.list' ? { sessions: [S1] } : method === 'session.subscribe' ? {} : undefined),
  });
  cleanups.add(() => e.close());
  return e;
}

/** 等 chat 接上 s1：第一条连接上已经发过 session.subscribe。 */
function chat(e: FakeClientEntry) {
  return runCli(['chat', '--session', 's1', '--url', e.url, '--ca', writeCaFile(e.ca)], cliEnv({ DEEPSEA_TOKEN: FAKE_TOKEN }), cleanups);
}

async function waitAttached(e: FakeClientEntry, cli: ReturnType<typeof chat>): Promise<void> {
  await waitUntil(() => e.conns.length === 1 && e.rpcs.includes('session.subscribe'), 10_000, 'CLI attached to s1');
  // 订阅的响应发出后 chat 才进入等输入的状态；等它打印出会话提示行
  await waitUntil(() => cli.stderrLines().some((l) => l.startsWith('deepsea: session s1')), 10_000, 'session prompt');
}

test('chat 中被管理端以 4001 断开：提示账号已停用，以 1 退出，不再重连', async () => {
  const e = await entry();
  const cli = chat(e);
  await waitAttached(e, cli);
  e.conns[0]!.close(4001, 'account disabled');
  const exit = await cli.waitExit(10_000);
  expect(exit.code).toBe(1);
  expect(cli.stderrLines()).toContain('deepsea: account disabled');
  expect(e.handshakes).toBe(1);
}, 20_000);

test('chat 中断线、重连时握手回 409：提示没有分配 VM，以 1 退出', async () => {
  const e = await entry();
  const cli = chat(e);
  await waitAttached(e, cli);
  e.reject = 409;
  e.conns[0]!.terminate();
  const exit = await cli.waitExit(10_000);
  expect(exit.code).toBe(1);
  expect(cli.stderrLines(), JSON.stringify(cli.stderrLines())).toContain('deepsea: no VM assigned');
  expect(e.handshakes).toBe(2);
}, 20_000);

test('一开始握手就回 409：提示没有分配 VM（只一条），非 0 退出', async () => {
  const e = await entry();
  e.reject = 409;
  const cli = chat(e);
  const exit = await cli.waitExit(10_000);
  expect(exit.code).not.toBe(0);
  expect(cli.stderrLines().filter((l) => l.includes('no VM assigned'))).toEqual(['deepsea: no VM assigned']);
  expect(e.handshakes).toBe(1);
}, 20_000);
