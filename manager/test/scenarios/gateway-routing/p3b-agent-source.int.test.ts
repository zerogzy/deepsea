// 场景测试：gateway-routing / 中转端入口只接受 VM 网络来的连接
// 依据：openspec/changes/p3b-vm-access/specs/gateway-routing/spec.md「中转端入口只接受 VM 网络来的连接」，
// design.md 决策 6（TLS 握手之前查来源；网卡 vEthernet (<上行交换机名>)，默认 Default Switch；网段现读、缓存 5 秒；
// 找不到网卡全部拒绝、告警 agent_entry_no_vm_network 只告警一次；init 写入 vm-network，startTestManager 用 any）。
//
// 集成层：网卡列表和连接的来源地址经 startTestManager({ agentEntrySource }) 注入（真实连接都来自 127.0.0.1），
// 见 ../agent-source-fixture.ts。"连接被断开"的断言都配了正面对照：同一个管理端、同一份配置下，合法来源的连接能握手上线。
//
// "在 TLS 握手之前被断开"用两种连接确认：
// - 只做 TLS 握手（rawTlsHandshake）：没有 secureConnect；
// - 带有效接入凭据的 WebSocket（tm.connectAgent）：在连接层面失败（没有 HTTP 状态码），没有 agent_online。
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { DB_FILE, initDataDir } from '../../../src/data-dir.ts';
import { resolveSettings } from '../../../src/settings.ts';
import { openStore } from '../../../src/store/index.ts';
import { createFakeClock, makeTempDir, startTestManager } from '../../../../packages/test-kit/src/index.ts';
import type { TestManager } from '../../../../packages/test-kit/src/index.ts';
import {
  createAgentSourceInjection,
  expectDroppedAtConnection,
  hostNics,
  onlineCount,
  rawTlsHandshake,
  secretPieces,
} from '../agent-source-fixture.ts';


/** 握手成功之后等 agent_online 日志最多多久。 */
const ONLINE_WAIT_MS = 5_000;
/** 用例期限：起管理端、建 VM（一次后台登录的 scrypt）、几条本机回环连接；宿主机忙时留余量。 */
const TEST_TIMEOUT_MS = 30_000;

let tm: TestManager | undefined;
afterEach(async () => {
  await tm?.stop();
  tm = undefined;
});

/** 用有效的接入凭据连 /agent，断言握手成功并登记上线（第 n 次）。 */
async function expectOnline(m: TestManager, vmId: string, agentToken: string, label: string): Promise<void> {
  const onlineBefore = onlineCount(m, vmId);
  const offlineBefore = offlineCount(m, vmId);
  const r = await m.connectAgent(agentToken);
  expect(r.ok, `${label}：握手应成功，实际 ${JSON.stringify(r.ok ? {} : { status: r.status, error: r.error })}`).toBe(true);
  if (!r.ok) return;
  await m.waitForLog('agent_online', () => onlineCount(m, vmId) > onlineBefore, ONLINE_WAIT_MS);
  r.conn.terminate();
  // 等管理端处理完这条连接的断开，免得下一条连接被当成"替换旧连接"
  await m.waitForLog('agent_offline', () => offlineCount(m, vmId) > offlineBefore, ONLINE_WAIT_MS);
}

function offlineCount(m: TestManager, vmId: string): number {
  return m.logs().filter((e) => e.event === 'agent_offline' && e.agentId === vmId).length;
}

/** 断言这条连接在 TLS 握手之前被断开，中转端没有登记上线。 */
async function expectRejected(m: TestManager, vmId: string, agentToken: string, label: string): Promise<void> {
  const raw = await rawTlsHandshake(m);
  expect(raw.secure, `${label}：TLS 握手不应完成`).toBe(false);
  const before = onlineCount(m, vmId);
  const r = expectDroppedAtConnection(await m.connectAgent(agentToken));
  expect(r, `${label}：应在连接层面断开，不是 HTTP 状态码`).toMatchObject({ dropped: true });
  expect(onlineCount(m, vmId), `${label}：不应登记上线`).toBe(before);
}

function rejectedLogs(m: TestManager): Array<Record<string, unknown>> {
  return m.logs().filter((e) => e.event === 'agent_entry_rejected');
}

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 来自 VM 网络',
  async () => {
    const src = createAgentSourceInjection(hostNics('172.28.96.1/20'));
    tm = await startTestManager({ settings: { 'agentEntry.allowFrom': 'vm-network' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');

    src.setSource('172.28.97.5');
    expect((await rawTlsHandshake(tm)).secure).toBe(true);
    await expectOnline(tm, vmId, agentToken, '172.28.97.5');
    expect(rejectedLogs(tm)).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 来自别的网段',
  async () => {
    const src = createAgentSourceInjection(hostNics('172.28.96.1/20'));
    tm = await startTestManager({ settings: { 'agentEntry.allowFrom': 'vm-network' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');

    src.setSource('192.168.1.50');
    await expectRejected(tm, vmId, agentToken, '192.168.1.50');
    expect(onlineCount(tm, vmId)).toBe(0);

    // 日志：agent_entry_rejected 带来源地址，没有接入凭据（整条日志行里都没有凭据的任何一段）
    const rejected = rejectedLogs(tm);
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    for (const e of rejected) expect(JSON.stringify(e)).toContain('192.168.1.50');
    for (const line of tm.logLines) {
      for (const piece of secretPieces(agentToken)) expect(line.includes(piece), `日志里出现了接入凭据的片段：${line}`).toBe(false);
    }

    // 对照：同一个管理端上，来自 VM 网络的连接能握手上线
    src.setSource('172.28.97.5');
    await expectOnline(tm, vmId, agentToken, '对照 172.28.97.5');
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 来自本机回环',
  async () => {
    const src = createAgentSourceInjection(hostNics('172.28.96.1/20'));
    tm = await startTestManager({ settings: { 'agentEntry.allowFrom': 'vm-network' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');

    // 不改来源：真实的 127.0.0.1
    src.setSource(undefined);
    await expectRejected(tm, vmId, agentToken, '127.0.0.1');
    expect(rejectedLogs(tm).some((e) => JSON.stringify(e).includes('127.0.0.1'))).toBe(true);

    // 对照：来自 VM 网络的连接能握手上线
    src.setSource('172.28.97.5');
    await expectOnline(tm, vmId, agentToken, '对照 172.28.97.5');
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 网段变了',
  async () => {
    const clock = createFakeClock();
    const src = createAgentSourceInjection(hostNics('172.28.96.1/20'));
    tm = await startTestManager({ clock, settings: { 'agentEntry.allowFrom': 'vm-network' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');

    // 变之前：旧网段能连，新网段的地址不行（网段确实来自注入的网卡）
    src.setSource('172.28.97.5');
    await expectOnline(tm, vmId, agentToken, '变之前 172.28.97.5');
    src.setSource('172.30.1.7');
    await expectRejected(tm, vmId, agentToken, '变之前 172.30.1.7');

    // 网卡地址变了，10 秒后
    src.setInterfaces(hostNics('172.30.0.1/20'));
    await clock.advanceAsync(10_000);

    src.setSource('172.30.1.7');
    await expectOnline(tm, vmId, agentToken, '变之后 172.30.1.7');
    // 旧网段的地址不再落在网卡的网段里
    src.setSource('172.28.97.5');
    await expectRejected(tm, vmId, agentToken, '变之后 172.28.97.5');
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 找不到网卡',
  async () => {
    const clock = createFakeClock();
    const src = createAgentSourceInjection(hostNics(undefined));
    tm = await startTestManager({ clock, settings: { 'agentEntry.allowFrom': 'vm-network' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');
    const s = await tm.adminSession();

    // 先后两条连接，来源都在"本该是"的 VM 网段里：都被断开
    src.setSource('172.28.97.5');
    await expectRejected(tm, vmId, agentToken, '第一条');
    await expectRejected(tm, vmId, agentToken, '第二条');
    expect(onlineCount(tm, vmId)).toBe(0);

    const alerts = await s.get('/admin/api/alerts');
    expect(alerts.status).toBe(200);
    const noNic = (alerts.body.alerts as Array<{ kind: string }>).filter((a) => a.kind === 'agent_entry_no_vm_network');
    expect(noNic).toHaveLength(1);

    // 对照：网卡出现之后（过了缓存期），同一来源能握手上线
    src.setInterfaces(hostNics('172.28.96.1/20'));
    await clock.advanceAsync(10_000);
    await expectOnline(tm, vmId, agentToken, '网卡出现后');
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 不限制',
  async () => {
    // 宿主机上连那张网卡都没有：any 时完全不查，也不告警
    const src = createAgentSourceInjection(hostNics(undefined));
    tm = await startTestManager({ settings: { 'agentEntry.allowFrom': 'any' }, agentEntrySource: src.inject });
    const { vmId, agentToken } = await tm.createVm('vm-a');

    src.setSource(undefined); // 真实的 127.0.0.1
    expect((await rawTlsHandshake(tm)).secure).toBe(true);
    await expectOnline(tm, vmId, agentToken, '127.0.0.1');
    expect(rejectedLogs(tm)).toEqual([]);

    const s = await tm.adminSession();
    const alerts = await s.get('/admin/api/alerts');
    expect(alerts.status).toBe(200);
    expect((alerts.body.alerts as Array<{ kind: string }>).filter((a) => a.kind === 'agent_entry_no_vm_network')).toEqual([]);
  },
  TEST_TIMEOUT_MS,
);

test(
  'gateway-routing / 中转端入口只接受 VM 网络来的连接 / 新建的数据目录默认限制',
  async () => {
    // 和 `node manager/src/main.ts init` 一样调 initDataDir：不给 settings
    const root = makeTempDir('agentsrc-init');
    const dir = path.join(root, 'data');
    mkdirSync(dir);
    await initDataDir({ dataDir: dir, username: 'admin', password: 'deepsea-test-admin-1', skipAcl: true });
    const store = openStore(path.join(dir, DB_FILE));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    try {
      const stored = store.settings.all();
      // init 写入了 vm-network（不只是读的时候取默认值）
      expect(stored['agentEntry.allowFrom']).toBe('vm-network');
      expect(resolveSettings(stored)['agentEntry.allowFrom']).toBe('vm-network');
    } finally {
      store.close();
    }
  },
  TEST_TIMEOUT_MS,
);
