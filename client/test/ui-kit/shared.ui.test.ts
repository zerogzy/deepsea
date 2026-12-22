// startSharedUi（p1c design.md 决策 14「界面层的提速」）：一套后端加一个已登录的应用，beginCase 换回放、RPC 从这里算起。
import { afterAll, beforeAll, expect, test } from 'vitest';
import { CONNECTION_STATE_TEXT } from '../../src/main/agent-remote.ts';
import { createReplaySpawnSequence, loadRecording } from '../../../packages/test-kit/src/index.ts';
import { ids } from '../ui/ids.ts';
import { startSharedUi } from './index.ts';
import type { SharedUi } from './index.ts';

let ui: SharedUi | undefined;
beforeAll(async () => {
  ui = await startSharedUi({ claude: loadRecording('single') });
});
afterAll(async () => {
  await ui?.close();
});

test('启动后已登录、已连接', async () => {
  const status = ui!.w.getByTestId(ids.main.connectionStatus);
  expect((await status.textContent())?.trim()).toBe(CONNECTION_STATE_TEXT.connected);
  expect(await ui!.w.getByTestId(ids.login.page).isVisible()).toBe(false);
});

test('beginCase 之后 rpcs 只含这个用例的，新开的会话用新的回放', async () => {
  // 前提：登录后应用已经发过 RPC，否则"从这里算起"测不出来
  expect(ui!.be.gateway.rpcs.length).toBeGreaterThan(0);
  const seq = createReplaySpawnSequence([loadRecording('single')]);
  ui!.beginCase(seq);
  expect(ui!.rpcs()).toEqual([]);
  const other = await ui!.be.connectOtherClient();
  const { sid } = await other.call('session.open', { cwd: ui!.be.sandbox.home });
  await other.call('session.send', { sid, message: { type: 'user', message: { role: 'user', content: 'ping' } } });
  await expect.poll(() => seq.spawns.length, { timeout: 5_000 }).toBe(1);
  expect(ui!.rpcs('session.open')).toEqual([{ method: 'session.open', params: { cwd: ui!.be.sandbox.home } }]);
  expect(ui!.rpcs('session.send').map((r) => r.params.sid)).toEqual([sid]);
});
