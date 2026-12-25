// 场景测试：vm-health（管理端这一侧）/ 检测 claude.ai 连接器
// 依据：openspec/changes/p2-manager/specs/vm-health/spec.md「检测 claude.ai 连接器」的"接了一个连接器"的管理端那一半：
// 列表不为空时，管理端在这台 VM 上标 connectors，告警页记一条，提示"这个订阅账号接了 claude.ai 连接器，子账号能用到，
// 请到 claude.ai 断开"（中转端怎样检测在 agent/test/scenarios/vm-health/connectors.int.test.ts）。
// design.md 决策 13（connectors：列表不为空时标上；列表变了才再告警一次；为空时清掉；为 null（检测失败）时不动）、
// 决策 7（GET alerts?unresolved=1 新的在前，每条带 message）、决策 18（假时钟）。
//
// 中转端用原始连接（answerHealth: false），测试自己回每一次 agent.health。
import { afterEach, describe, expect, test } from 'vitest';
import { createFakeClock, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { AdminClient, FakeClock, TestManager } from '../../../../packages/test-kit/src/index.ts';
import { createVmAs } from '../helpers.ts';
import { CONNECTORS_MESSAGE, healthWith, loggedIn, pollOnce, rawAgentNoHealth, unresolvedAlerts } from './helpers.ts';

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

async function setup(): Promise<{ m: TestManager; s: AdminClient; clock: FakeClock }> {
  const clock = createFakeClock();
  const m = await startTestManager({ clock });
  tm = m;
  return { m, s: await m.adminSession(), clock };
}

const withConnectors = (connectors: string[] | null) =>
  healthWith({ auth: loggedIn().auth, connectors, connectorsCheckedAt: connectors === null ? null : '2026-12-24T00:00:00.000Z' });

const connectorAlerts = async (s: AdminClient): Promise<any[]> => (await unresolvedAlerts(s)).filter((a) => a.kind === 'connectors');

describe('vm-health / 检测 claude.ai 连接器 / 接了一个连接器（管理端）', () => {
  test('健康信息里有连接器：GET vms/<ID> 的 connectors 是这个列表，告警页多一条 connectors，message 是规格里那句提示', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);
    const A = await rawAgentNoHealth(m, vmId, agentToken);

    // 没有连接器时：不标、不告警
    let vm = await pollOnce(clock, A, s, vmId, withConnectors([]));
    expect(vm.connectors).toBeNull();
    expect(await connectorAlerts(s)).toEqual([]);

    vm = await pollOnce(clock, A, s, vmId, withConnectors(['claude.ai DeepSea Test Docs']));
    expect(vm.connectors).toEqual(['claude.ai DeepSea Test Docs']);
    // 列表接口里也一样
    const list = await s.get('/admin/api/vms');
    expect(list.status).toBe(200);
    const listed = (list.body.vms as any[]).find((v) => v.id === vmId);
    expect(listed?.connectors).toEqual(['claude.ai DeepSea Test Docs']);
    const alerts = await connectorAlerts(s);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'connectors', vmId, vmName: 'vm-a', message: CONNECTORS_MESSAGE, resolvedAt: null });
    expect(Number.isNaN(Date.parse(alerts[0].at))).toBe(false);
  });

  test('同一个列表再来一次不再多告警；列表变了再告警一次（新的在前）', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);
    const A = await rawAgentNoHealth(m, vmId, agentToken);

    await pollOnce(clock, A, s, vmId, withConnectors(['claude.ai DeepSea Test Docs']));
    expect(await connectorAlerts(s)).toHaveLength(1);

    let vm = await pollOnce(clock, A, s, vmId, withConnectors(['claude.ai DeepSea Test Docs']));
    expect(vm.connectors).toEqual(['claude.ai DeepSea Test Docs']);
    expect(await connectorAlerts(s)).toHaveLength(1);

    vm = await pollOnce(clock, A, s, vmId, withConnectors(['claude.ai DeepSea Test Docs', 'claude.ai Gmail']));
    expect(vm.connectors).toEqual(['claude.ai DeepSea Test Docs', 'claude.ai Gmail']);
    const alerts = await connectorAlerts(s);
    expect(alerts).toHaveLength(2);
    expect(alerts[0].message).toBe(CONNECTORS_MESSAGE);
    expect(alerts[1].message).toBe(CONNECTORS_MESSAGE);
    expect(Date.parse(alerts[0].at)).toBeGreaterThan(Date.parse(alerts[1].at));
  });

  test('补充（决策 13）：检测失败（connectors 为 null）不动标记、不告警；之后列表为空时清掉标记', async () => {
    const { m, s, clock } = await setup();
    const { vmId, agentToken } = await createVmAs(m, s, 'vm-a');
    m.markReady(vmId);
    const A = await rawAgentNoHealth(m, vmId, agentToken);

    await pollOnce(clock, A, s, vmId, withConnectors(['claude.ai Gmail']));
    let vm = await pollOnce(clock, A, s, vmId, withConnectors(null));
    expect(vm.connectors).toEqual(['claude.ai Gmail']);
    expect(await connectorAlerts(s)).toHaveLength(1);

    vm = await pollOnce(clock, A, s, vmId, withConnectors([]));
    expect(vm.connectors).toBeNull();
    expect(await connectorAlerts(s)).toHaveLength(1);
  });
});
