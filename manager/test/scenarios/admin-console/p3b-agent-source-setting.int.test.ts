// 场景测试：admin-console / P3b 新增的设置项 里中转端入口来源限制的两个场景
// 依据：openspec/changes/p3b-vm-access/specs/admin-console/spec.md「P3b 新增的设置项」，design.md 决策 6
// （agentEntry.allowFrom：vm-network 或 any，立即生效）。这条需求的其他场景（目录、备份、Hyper-V 设置）在第 21 组。
//
// 网卡列表和连接的来源地址经 startTestManager({ agentEntrySource }) 注入，见 ../agent-source-fixture.ts。
import { afterEach, expect, test } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/admin/http.ts';
import { startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import { createAgentSourceInjection, expectDroppedAtConnection, hostNics, onlineCount, rawTlsHandshake } from '../agent-source-fixture.ts';

const NAME = 'admin-console / P3b 新增的设置项';

/** 握手成功之后等 agent_online 日志最多多久。 */
const ONLINE_WAIT_MS = 5_000;
/** 用例期限：起管理端、建 VM 和后台登录（scrypt）、几条本机回环连接；宿主机忙时留余量。 */
const TEST_TIMEOUT_MS = 30_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

test(
  `${NAME} / 来源限制的值不对`,
  async () => {
    tm = await startTestManager();
    const s = await tm.adminSession();
    const before = await s.get('/admin/api/settings');
    expect(before.status).toBe(200);
    expect(before.body.settings['agentEntry.allowFrom']).toBe('any');

    const res = await s.put('/admin/api/settings', { 'agentEntry.allowFrom': 'lan' });
    expect(res.status).toBe(400);
    expect(res.body?.error).toBe('bad_setting');
    expect(res.body?.field).toBe('agentEntry.allowFrom');
    expect(res.body?.message).toBe(ERROR_MESSAGES.bad_setting);
    // 原来的值不变
    expect((await s.get('/admin/api/settings')).body.settings).toEqual(before.body.settings);
  },
  TEST_TIMEOUT_MS,
);

test(
  `${NAME} / 来源限制立即生效`,
  async () => {
    const src = createAgentSourceInjection(hostNics('172.28.96.1/20'));
    tm = await startTestManager({ settings: { 'agentEntry.allowFrom': 'any' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');
    const s = await tm.adminSession();

    // 改之前（any）：本机 127.0.0.1 的连接能握手上线
    src.setSource(undefined);
    const first = await tm.connectAgent(agentToken);
    expect(first.ok, '改之前应能连上').toBe(true);
    await tm.waitForLog('agent_online', (e) => e.agentId === vmId, ONLINE_WAIT_MS);
    if (first.ok) first.conn.terminate();
    await tm.waitForLog('agent_offline', (e) => e.agentId === vmId, ONLINE_WAIT_MS);

    // 改成 vm-network，不重启
    const put = await s.put('/admin/api/settings', { 'agentEntry.allowFrom': 'vm-network' });
    expect(put.status).toBe(200);
    expect(put.body.settings['agentEntry.allowFrom']).toBe('vm-network');
    expect(put.body.restartRequired).toBe(false);

    // 之后本机 127.0.0.1 的连接被断开：TLS 握手不完成，带凭据的 WebSocket 在连接层面失败，没有再次上线
    expect((await rawTlsHandshake(tm)).secure, '改之后 TLS 握手不应完成').toBe(false);
    const onlineBefore = onlineCount(tm, vmId);
    expect(expectDroppedAtConnection(await tm.connectAgent(agentToken))).toMatchObject({ dropped: true });
    expect(onlineCount(tm, vmId)).toBe(onlineBefore);

    // 对照：同一个管理端上，来自 VM 网络的连接仍能握手上线（限制生效的是来源检查，不是入口坏了）
    src.setSource('172.28.97.5');
    const ok = await tm.connectAgent(agentToken);
    expect(ok.ok, '来自 VM 网络的连接应能连上').toBe(true);
    await tm.waitForLog('agent_online', () => onlineCount(tm!, vmId) > onlineBefore, ONLINE_WAIT_MS);
    if (ok.ok) ok.conn.terminate();
  },
  TEST_TIMEOUT_MS,
);
